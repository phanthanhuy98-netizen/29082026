// api/ai-scan.js — Vercel Serverless Function (DMS ĐẠI ĐÔNG PRO)
//   1) mode: "invoice" -> Đọc ảnh bảng kê xuất kho + Checksum toán học (Kiện × Q/c + Lẻ = Lượng)
//   2) mode: "product" -> Nhận diện bao bì/thùng (phân biệt Thùng/Lẻ) & mã vạch
//   3) mode: "text"    -> Đọc tin nhắn Zalo / văn bản / bảng Excel dán vào (lọc bỏ rác, tách đúng món & SL)

function parseVnNumber(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? val : 0;
  }
  const s = String(val || '').trim();
  if (!s) return 0;
  const cleaned = s
    .replace(/\s+/g, '')
    .replace(/\.(?=\d{3}(?:\D|$))/g, '')
    .replace(',', '.');
  const num = Number(cleaned.replace(/[^0-9.-]/g, ''));
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function extractJsonText(rawText) {
  let s = String(rawText || '').trim();
  s = s.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/i, '').trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first !== -1 && last > first) {
    return s.slice(first, last + 1);
  }
  return s;
}

function cleanInvoiceName(rawName, code) {
  let name = String(rawName || '').replace(/\s+/g, ' ').trim();
  if (code) {
    const esc = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    name = name.replace(new RegExp('^' + esc + '\\s*[-–:]?\\s*', 'i'), '');
  }
  name = name.replace(/\s+\d{1,3}(?:[.,]\d{3})+(?:\s+\d{1,3}(?:[.,]\d{3})+)+(?:\s+\d{1,3})?\s*$/, '');
  return name.trim();
}

function normalizeInvoiceData(parsed, isTextMode = false) {
  const docTitle = String(parsed && parsed.docTitle ? parsed.docTitle : '').trim();
  const rawItems = Array.isArray(parsed && parsed.items) ? parsed.items : [];
  const items = [];

  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i] || {};
    const code = String(it.code || '').trim();
    const name = cleanInvoiceName(it.name || it.productName || '', code);
    if (!name && !code) continue;

    if (!code && /^(tổng|tong\s*cong|cộng|ctcp|công\s*ty|trang\s*\d)/i.test(name)) continue;

    let cartons = parseVnNumber(it.cartons);
    let oddQty = parseVnNumber(it.oddQty);
    let qty = parseVnNumber(it.qty);
    let packSize = parseVnNumber(it.packSize);
    const unit = String(it.unit || '').trim();
    const isLargeUnit = /^(thùng|thung|kiện|kien|thg|th|bao|két|ket)$/i.test(unit);
    let note = String(it.note || '').trim();
    let mathOk = true;
    let mathWarning = '';

    if (packSize <= 1 && name) {
      const m = name.match(/(\d{1,3})\s*(?:gói|goi|hộp|hop|tô|to|ly|chai|lon|lốc|loc|cây|cay|bịch|bich|túi|tui)\s*(?:x|\*)/i);
      if (m) packSize = Number(m[1]) || 0;
    }

    if (packSize > 1 && (cartons > 0 || oddQty > 0)) {
      const expected = Math.round((cartons * packSize + oddQty) * 100) / 100;
      if (qty <= 0 || (oddQty === 0 && qty === cartons && (isTextMode || isLargeUnit))) {
        qty = expected;
      } else if (Math.abs(qty * 1000 - expected) <= 0.01) {
        qty = expected;
      } else if (!isTextMode && Math.abs(qty - expected) > 0.01) {
        mathOk = false;
        const expr = cartons + '×' + packSize + (oddQty > 0 ? '+' + oddQty : '') + '=' + expected;
        mathWarning = 'Lệch cột số liệu (' + expr + ' ≠ Lượng ' + qty + ') — cần đối chiếu ảnh gốc';
      } else if (isTextMode) {
        qty = expected;
      }
    } else if (cartons === 0 && oddQty === 0 && qty > 0) {
      if (packSize > 1 && !isLargeUnit && qty >= packSize) {
        cartons = Math.floor(qty / packSize);
        oddQty = Math.round((qty % packSize) * 100) / 100;
      } else if (isLargeUnit) {
        cartons = qty;
        oddQty = 0;
        if (packSize > 1) qty = Math.round(cartons * packSize * 100) / 100;
      } else {
        oddQty = qty;
      }
    }

    if (qty <= 0 && cartons <= 0 && oddQty <= 0) {
      qty = 1;
      oddQty = 1;
      mathOk = false;
      mathWarning = 'Chưa rõ số lượng, cần kiểm tra lại';
      if (!note) note = mathWarning;
    }

    items.push({
      rawLine: (code ? code + ' - ' : '') + (name || code),
      code,
      name: name || code,
      cartons,
      oddQty,
      unit,
      qty,
      packSize: packSize > 1 ? packSize : 0,
      note,
      mathOk,
      mathWarning
    });
  }

  return { docTitle, items };
}

function normalizeProductData(parsed) {
  const d = parsed || {};
  const rawPackType = String(d.packType || 'unknown').toLowerCase().trim();
  const packType = rawPackType === 'thung' || rawPackType === 'le' ? rawPackType : 'unknown';

  return {
    brand: String(d.brand || '').trim(),
    productName: String(d.productName || '').trim(),
    variant: String(d.variant || '').trim(),
    volumeOrWeight: String(d.volumeOrWeight || '').trim(),
    packSize: String(d.packSize || '').trim(),
    packType,
    barcodeText: String(d.barcodeText || '').replace(/\s+/g, '').trim(),
    keywords: Array.isArray(d.keywords) ? d.keywords.map((x) => String(x || '').trim()).filter(Boolean) : [],
    summary: String(d.summary || '').trim()
  };
}

function formatFriendlyGeminiError(rawMsg, statusCode) {
  const msg = String(rawMsg || '').trim();
  if (statusCode === 429 || statusCode === 503 || /quota|rate|resource_exhausted|high demand|overloaded|unavailable/i.test(msg)) {
    return 'Máy chủ nhận diện đang bận tạm thời, bạn đợi 3–5 giây rồi thử lại nhé.';
  }
  if (/api key|permission_denied|unauthenticated|api_key_invalid/i.test(msg)) {
    return 'Khóa kết nối nhận diện chưa hợp lệ hoặc chưa được cấu hình trên máy chủ.';
  }
  if (/not found|model/i.test(msg) && statusCode === 404) {
    return 'Mô hình nhận diện chưa khả dụng trên tài khoản hiện tại.';
  }
  if (!msg) {
    return 'Không thể xử lý yêu cầu lúc này (mã lỗi ' + (statusCode || 500) + ').';
  }
  return 'Không thể xử lý: ' + msg;
}

const INVOICE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    docTitle: { type: 'STRING' },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          code: { type: 'STRING' },
          name: { type: 'STRING' },
          cartons: { type: 'NUMBER' },
          oddQty: { type: 'NUMBER' },
          unit: { type: 'STRING' },
          qty: { type: 'NUMBER' },
          packSize: { type: 'NUMBER' },
          note: { type: 'STRING' }
        },
        required: ['code', 'name', 'cartons', 'oddQty', 'unit', 'qty', 'packSize', 'note']
      }
    }
  },
  required: ['docTitle', 'items']
};

const PRODUCT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    brand: { type: 'STRING' },
    productName: { type: 'STRING' },
    variant: { type: 'STRING' },
    volumeOrWeight: { type: 'STRING' },
    packSize: { type: 'STRING' },
    packType: { type: 'STRING', enum: ['thung', 'le', 'unknown'] },
    barcodeText: { type: 'STRING' },
    keywords: { type: 'ARRAY', items: { type: 'STRING' } },
    summary: { type: 'STRING' }
  },
  required: ['brand', 'productName', 'variant', 'volumeOrWeight', 'packSize', 'packType', 'barcodeText', 'keywords', 'summary']
};

function isAllowedOrigin(req) {
  const origin = String(req.headers.origin || '').trim();
  const referer = String(req.headers.referer || '').trim();
  const source = origin || referer;
  if (!source) return true;

  const customAllowed = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  try {
    const host = new URL(source).hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.vercel.app')) return true;
    return customAllowed.some((allowed) => {
      try { return new URL(allowed).hostname.toLowerCase() === host; }
      catch (_) { return allowed.toLowerCase() === host; }
    });
  } catch (_) {
    return false;
  }
}

async function callGemini(model, apiKey, systemPrompt, userPrompt, mimeType, base64Data, responseSchema, maxOutputTokens) {
  const cleanModel = String(model || 'gemini-2.5-flash').trim();
  const endpoint = 'https:' + '//generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(cleanModel) + ':generateContent';
  const userParts = [{ text: userPrompt }];
  if (base64Data) {
    userParts.push({
      inlineData: {
        mimeType: mimeType || 'image/jpeg',
        data: base64Data
      }
    });
  }

  const geminiRes = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: systemPrompt }]
      },
      contents: [
        {
          role: 'user',
          parts: userParts
        }
      ],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: maxOutputTokens || 4096,
        responseMimeType: 'application/json',
        responseSchema
      }
    })
  });

  const geminiJson = await geminiRes.json().catch(() => null);
  if (!geminiRes.ok) {
    const apiErrMsg = geminiJson && geminiJson.error && geminiJson.error.message ? geminiJson.error.message : '';
    const err = new Error(formatFriendlyGeminiError(apiErrMsg, geminiRes.status));
    err.status = geminiRes.status;
    throw err;
  }

  const textOut =
    geminiJson &&
    geminiJson.candidates &&
    geminiJson.candidates[0] &&
    geminiJson.candidates[0].content &&
    Array.isArray(geminiJson.candidates[0].content.parts)
      ? geminiJson.candidates[0].content.parts.map((p) => p.text || '').join('').trim()
      : '';

  if (!textOut) {
    const err = new Error('Không trích xuất được dữ liệu hàng hóa rõ ràng, vui lòng kiểm tra lại.');
    err.status = 502;
    throw err;
  }

  return JSON.parse(extractJsonText(textOut));
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const origin = req.headers.origin || '';
  if (origin && isAllowedOrigin(req)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-DMS-Client');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Phương thức yêu cầu không được hỗ trợ.' });
  }

  if (!isAllowedOrigin(req) || req.headers['x-dms-client'] !== 'dms-daidong-web') {
    return res.status(403).json({ ok: false, error: 'Truy cập không hợp lệ.' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      ok: false,
      error: 'Chưa thiết lập khóa GEMINI_API_KEY trên hệ thống triển khai.'
    });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const mode = body.mode === 'product' ? 'product' : (body.mode === 'text' ? 'text' : 'invoice');

    let mimeType = 'image/jpeg';
    let base64Data = '';
    let rawText = '';

    if (mode === 'text') {
      rawText = String(body.rawText || '').trim();
      if (!rawText) {
        return res.status(400).json({ ok: false, error: 'Chưa có văn bản gửi lên.' });
      }
      if (rawText.length > 20000) {
        return res.status(413).json({ ok: false, error: 'Văn bản quá dài (tối đa 20.000 ký tự).' });
      }
    } else {
      const rawImage = String(body.imageBase64 || '').trim();
      if (!rawImage) {
        return res.status(400).json({ ok: false, error: 'Chưa có dữ liệu ảnh gửi lên.' });
      }
      if (rawImage.length > 5_500_000) {
        return res.status(413).json({ ok: false, error: 'Ảnh gửi lên quá nặng, vui lòng thử lại.' });
      }
      base64Data = rawImage;
      const match = rawImage.match(/^data:(image\/(?:jpeg|jpg|png|webp|heic|heif));base64,(.+)$/i);
      if (match) {
        mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
        base64Data = match[2];
      }
    }

    let systemPrompt = '';
    let userPrompt = '';

    if (mode === 'text') {
      systemPrompt = [
        'Bạn là trợ lý kho phân phối hàng tiêu dùng (FMCG) tại Việt Nam.',
        'Nhiệm vụ: Đọc đoạn văn bản bất kỳ (tin nhắn Zalo, bảng copy Excel, ghi chú đặt hàng) và CHỈ trích xuất các MẶT HÀNG + SỐ LƯỢNG cần soạn.',
        'Quy tắc bắt buộc:',
        '- LOẠI BỎ HOÀN TOÀN nội dung không phải hàng hóa: lời chào, tên người gửi, giờ chat Zalo, SĐT, địa chỉ, giờ giao, tài khoản ngân hàng, tổng tiền, chiết khấu, VAT, cảm ơn.',
        '- Nếu nhiều mặt hàng viết chung 1 dòng (cách nhau bởi dấu phẩy, chấm phẩy, "và", "với", "+") phải TÁCH THÀNH TỪNG MỤC RIÊNG.',
        '- Hiểu cả số lượng đứng TRƯỚC tên hàng ("5 thùng hảo hảo", "3t omachi", "2 cây 11SGB/") lẫn đứng SAU tên hàng ("hảo hảo 5t", "11SGB/ x 3").',
        '- Quy ước đơn vị VN: "t", "th", "thg", "thùng", "kiện" -> điền vào cartons (số thùng); các đơn vị lẻ ("cây", "gói", "hộp", "chai", "lon", "lốc", "can", "bịch", "túi", "cái") -> điền vào oddQty và unit.',
        '- Nếu có cả thùng và lẻ ("2 thùng 5 gói", "2T 5L") -> cartons: 2, oddQty: 5.',
        '- KHÔNG nhầm giá tiền (vd: 150k, 170.000đ) thành số lượng. Nếu có mã sản phẩm (vd: 11SGB/, 20M1+, 02KK00313) thì điền vào trường "code", không có thì "".',
        '- Nếu văn bản không có bất kỳ mặt hàng nào hợp lệ -> trả về items: [].',
        '- docTitle: trích tên khách hàng / tên đơn nếu thấy, không có thì "".'
      ].join('\n');
      userPrompt = 'Hãy lọc và trích xuất danh sách mặt hàng cần soạn từ đoạn văn bản sau:\n\n' + rawText;
    } else if (mode === 'invoice') {
      systemPrompt = [
        'Bạn là chuyên gia OCR đọc bảng kê xuất kho, toa hàng, phiếu giao hàng kho phân phối hàng tiêu dùng (FMCG) tại Việt Nam.',
        'Nhiệm vụ: Trích xuất TẤT CẢ các dòng sản phẩm trong ảnh theo đúng thứ tự từ trên xuống dưới, KHÔNG BỎ SÓT dòng nào.',
        'Quy tắc bắt buộc:',
        '- Bỏ qua tiêu đề bảng, dòng tên nhóm nhà cung cấp, dòng Tổng cộng, chiết khấu, VAT, số trang, chữ ký.',
        '- BỎ QUA HOÀN TOÀN cột "Giá" và cột "Thành tiền". KHÔNG ghép giá tiền hay thành tiền vào trường "name".',
        '- Với bảng kê có các cột: TT | Mã SP | Tên hàng | Kiện | Lẻ | ĐVT | Lượng | Giá | Thành tiền | Q/c:',
        '  + code: mã ở cột Mã SP, không có thì "".',
        '  + name: CHỈ tên đầy đủ hàng hóa (giữ nguyên quy cách trong tên nếu có, nối đủ nếu xuống 2 dòng).',
        '  + cartons: số ở cột Kiện / Thùng (ô trống ghi 0).',
        '  + oddQty: số ở cột Lẻ (ô trống ghi 0).',
        '  + unit: đơn vị tính ở cột ĐVT (vd: gói, hộp, chai, lốc, thùng).',
        '  + qty: tổng số lượng ở cột Lượng (dấu chấm hàng nghìn kiểu VN như "2.000" là 2000).',
        '  + packSize: số ở cột Q/c (không có ghi 0).',
        '- Với toa viết tay / toa không chia cột: mua theo thùng/kiện điền cartons, mua lẻ điền oddQty và qty.',
        '- note: để "" nếu đọc rõ; chỉ ghi chú ngắn nếu bị mờ hoặc che khuất.'
      ].join('\n');
      userPrompt = 'Hãy trích xuất đầy đủ mọi dòng hàng hóa gồm Mã SP, Tên hàng, Kiện, Lẻ, ĐVT, Lượng và Q/c (bỏ Giá và Thành tiền).';
    } else {
      systemPrompt = [
        'Bạn là chuyên gia nhận diện hàng tiêu dùng, thực phẩm, dầu ăn, đồ uống và thùng hàng kho tại Việt Nam.',
        'Nhiệm vụ: Đọc chính xác chữ in trên bao bì/thùng/nhãn sản phẩm để tìm đúng mã hàng trong danh mục kho.',
        'Quy tắc bắt buộc:',
        '- Đọc kỹ: thương hiệu (brand), tên sản phẩm (productName), hương vị/phân loại (variant), dung tích/khối lượng chính xác (vd: 65g, 75g, 330ml, 1L, 5L), quy cách đóng thùng (packSize) và dãy số mã vạch nếu thấy (barcodeText).',
        '- packType: ghi "thung" nếu ảnh là nguyên thùng carton / kiện lớn / lốc lớn; ghi "le" nếu là 1 gói/chai/lon/hộp lẻ; không chắc thì "unknown".',
        '- keywords: mảng 5 đến 10 từ khóa ngắn gồm thương hiệu, hương vị, dung tích/khối lượng và tên viết tắt phổ biến (vd: "Hảo Hảo" -> thêm "HH", "Tôm chua cay" -> thêm "TCC") để dễ khớp kho.'
      ].join('\n');
      userPrompt = 'Hãy nhận diện chính xác sản phẩm trong ảnh (phân biệt rõ thùng hay lẻ, dung tích và hương vị).';
    }

    const schema = mode === 'product' ? PRODUCT_SCHEMA : INVOICE_SCHEMA;
    const maxTokens = mode === 'product' ? 1024 : 8192;

    const modelsToTry =
      mode === 'invoice'
        ? Array.from(new Set(['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'].filter(Boolean)))
        : Array.from(new Set([process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite', 'gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash'].filter(Boolean)));

    let parsed = null;
    let lastErr = null;

    for (let i = 0; i < modelsToTry.length; i++) {
      try {
        parsed = await callGemini(modelsToTry[i], apiKey, systemPrompt, userPrompt, mimeType, base64Data, schema, maxTokens);
        break;
      } catch (err) {
        lastErr = err;
        const st = err && err.status ? err.status : 0;
        if (st !== 404 && st !== 429 && st !== 503 && st !== 500) {
          break;
        }
      }
    }

    if (!parsed) {
      const st = lastErr && lastErr.status === 429 ? 429 : 502;
      return res.status(st).json({
        ok: false,
        error: lastErr && lastErr.message
          ? lastErr.message
          : 'Không thể xử lý dữ liệu lúc này, vui lòng thử lại.'
      });
    }

    const normalized = mode === 'product'
      ? normalizeProductData(parsed)
      : normalizeInvoiceData(parsed, mode === 'text');

    return res.status(200).json({ ok: true, mode, data: normalized });
  } catch (err) {
    const rawErr = String(err && err.message ? err.message : '');
    const friendlyErr = /parse URL|Invalid URL|fetch failed|NetworkError|ECONNRESET|ETIMEDOUT/i.test(rawErr)
      ? 'Lỗi đường truyền khi kết nối máy chủ nhận diện. Vui lòng kiểm tra mạng và thử lại.'
      : (rawErr || 'Lỗi xử lý trên máy chủ.');

    return res.status(500).json({
      ok: false,
      error: friendlyErr
    });
  }
};

module.exports.config = {
  api: {
    bodyParser: {
      sizeLimit: '5mb'
    }
  }
};
