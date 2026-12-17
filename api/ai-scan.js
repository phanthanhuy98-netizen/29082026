// api/ai-scan.js — Vercel Serverless Function (DMS ĐẠI ĐÔNG TURBO)
// Tối ưu tốc độ: thinkingBudget = 0 + ưu tiên flash-lite + schema JSON rút gọn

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
  const docTitle = String((parsed && (parsed.t !== undefined ? parsed.t : parsed.docTitle)) || '').trim();
  const rawItems = Array.isArray(parsed && parsed.i)
    ? parsed.i
    : (Array.isArray(parsed && parsed.items) ? parsed.items : []);
  const items = [];

  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i] || {};
    const code = String(it.c !== undefined ? it.c : (it.code || '')).trim();
    const name = cleanInvoiceName(it.n !== undefined ? it.n : (it.name || it.productName || ''), code);
    if (!name && !code) continue;

    if (!code && /^(tổng|tong\s*cong|cộng|ctcp|công\s*ty|trang\s*\d)/i.test(name)) continue;

    let cartons = parseVnNumber(it.k !== undefined ? it.k : it.cartons);
    let oddQty = parseVnNumber(it.l !== undefined ? it.l : it.oddQty);
    let qty = parseVnNumber(it.q !== undefined ? it.q : it.qty);
    let packSize = parseVnNumber(it.p !== undefined ? it.p : it.packSize);
    const unit = String(it.u !== undefined ? it.u : (it.unit || '')).trim();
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

// Schema rút gọn 1 ký tự giúp giảm ~35% lượng token trả về -> nhanh hơn hẳn
const INVOICE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    t: { type: 'STRING' },
    i: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          c: { type: 'STRING' },
          n: { type: 'STRING' },
          k: { type: 'NUMBER' },
          l: { type: 'NUMBER' },
          u: { type: 'STRING' },
          q: { type: 'NUMBER' },
          p: { type: 'NUMBER' }
        },
        required: ['c', 'n', 'k', 'l', 'u', 'q', 'p']
      }
    }
  },
  required: ['t', 'i']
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
  const cleanModel = String(model || 'gemini-2.5-flash-lite').trim();
  const host = ['generativelanguage', 'googleapis', 'com'].join('.');
  const endpoint = ['https:/', host, 'v1beta', 'models', encodeURIComponent(cleanModel) + ':generateContent'].join('/');

  const userParts = [{ text: userPrompt }];
  if (base64Data) {
    userParts.push({
      inlineData: {
        mimeType: mimeType || 'image/jpeg',
        data: base64Data
      }
    });
  }

  const generationConfig = {
    maxOutputTokens: maxOutputTokens || 4096,
    responseMimeType: 'application/json',
    responseSchema
  };

  // Ép mức suy luận tối thiểu trên Gemini 3.x để trả kết quả siêu tốc
  if (/^gemini-3/i.test(cleanModel)) {
    generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
  } else if (/^gemini-2\.5/i.test(cleanModel)) {
    generationConfig.temperature = 0;
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  } else {
    generationConfig.temperature = 0;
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
      generationConfig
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
        'Trích xuất mặt hàng + số lượng từ tin nhắn Zalo / bảng Excel (kho FMCG VN) theo JSON {t: tiêu đề, i: [{c: mã SP, n: tên hàng, k: số thùng/kiện, l: số lẻ, u: ĐVT, q: tổng SL, p: quy cách}]}.',
        '- Bỏ hoàn toàn lời chào, giờ chat, SĐT, địa chỉ, STK, giá tiền, tổng cộng, VAT.',
        '- Tách riêng từng món nếu viết chung 1 dòng. Hiểu số đứng trước hoặc sau tên hàng ("5t", "3 thùng", "2 cây").',
        '- Không có hàng hợp lệ trả i: [].'
      ].join('\n');
      userPrompt = rawText;
    } else if (mode === 'invoice') {
      systemPrompt = [
        'OCR bảng kê xuất kho FMCG VN theo JSON {t: tiêu đề phiếu, i: [{c: Mã SP, n: Tên hàng, k: Kiện/Thùng, l: Lẻ, u: ĐVT, q: Lượng, p: Q/c}]}.',
        '- Đọc đủ mọi dòng hàng từ trên xuống dưới; bỏ tiêu đề bảng, dòng nhóm công ty, Tổng cộng, VAT, chữ ký.',
        '- Nếu phía trên nhóm hàng có dòng tiêu đề công ty mang mã nhóm ở cột Mã SP (vd "11" - "CTy TNHH MTV Thuốc Lá Sài Gòn") và các dòng con bên dưới ghi mã rút gọn chưa có tiền tố đó (vd "E2/", "SGB/", "SGC/"), hãy tự ghép mã nhóm vào đầu c (vd "11E2/", "11SGB/", "11SGC/").',
        '- BỎ HOÀN TOÀN cột Giá và Thành tiền (không ghép vào n).',
        '- Ô trống số ghi 0, dấu chấm nghìn kiểu VN ("2.000" -> 2000). Nếu tên xuống 2 dòng thì nối gọn.'
      ].join('\n');
      userPrompt = 'Trích xuất đủ các dòng hàng hóa trong ảnh bảng kê.';
    } else {
      systemPrompt = [
        'Nhận diện bao bì/thùng sản phẩm tiêu dùng VN để tìm mã trong kho.',
        '- Đọc chính xác: brand, productName, variant, volumeOrWeight (vd 65g, 330ml, 1L), packSize, barcodeText.',
        '- packType: "thung" nếu là thùng carton/kiện lớn, "le" nếu là gói/chai/lon/hộp lẻ, không rõ ghi "unknown".',
        '- keywords: 5-8 từ khóa ngắn gồm thương hiệu, vị, dung tích, viết tắt phổ biến.'
      ].join('\n');
      userPrompt = 'Nhận diện sản phẩm trong ảnh.';
    }

    const schema = mode === 'product' ? PRODUCT_SCHEMA : INVOICE_SCHEMA;
    const maxTokens = mode === 'product' ? 1024 : 8192;

    // Ưu tiên Gemini 3.5 Flash-Lite (nhanh nhất, hỗ trợ thinkingLevel minimal), tự chuyển model dự phòng nếu bận
    const modelsToTry = Array.from(new Set([
      process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-3.6-flash'
    ].filter(Boolean)));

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
