// api/ai-scan.js — Vercel Serverless Function (DMS ĐẠI ĐÔNG)
//   1) mode: "invoice" -> Đọc bảng kê xuất kho (Mã SP, Tên hàng, Kiện, Lẻ, ĐVT, Lượng, Q/c; bỏ Giá/Thành tiền)
//   2) mode: "product" -> Đọc bao bì/thùng sản phẩm & mã vạch để gợi ý mã SP trong kho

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

function normalizeInvoiceData(parsed) {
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
    let note = String(it.note || '').trim();

    if (packSize <= 1 && name) {
      const m = name.match(/(\d{1,3})\s*(?:gói|goi|hộp|hop|tô|to|ly|chai|lon|lốc|loc|cây|cay|bịch|bich|túi|tui)\s*(?:x|\*)/i);
      if (m) packSize = Number(m[1]) || 0;
    }

    if (packSize > 1 && (cartons > 0 || oddQty > 0)) {
      const expected = Math.round((cartons * packSize + oddQty) * 100) / 100;
      if (qty <= 0 || Math.abs(qty * 1000 - expected) <= 0.01 || Math.abs(qty - expected) > 0.01) {
        qty = expected;
      }
    } else if (cartons === 0 && oddQty === 0 && qty > 0) {
      if (packSize > 1 && qty >= packSize) {
        cartons = Math.floor(qty / packSize);
        oddQty = Math.round((qty % packSize) * 100) / 100;
      } else {
        oddQty = qty;
      }
    }

    if (qty <= 0 && cartons <= 0 && oddQty <= 0) {
      qty = 1;
      oddQty = 1;
      if (!note) note = 'Chưa đọc rõ số lượng, cần xem lại ảnh gốc';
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
      note
    });
  }

  return { docTitle, items };
}

function normalizeProductData(parsed) {
  const d = parsed || {};
  return {
    brand: String(d.brand || '').trim(),
    productName: String(d.productName || '').trim(),
    variant: String(d.variant || '').trim(),
    volumeOrWeight: String(d.volumeOrWeight || '').trim(),
    packSize: String(d.packSize || '').trim(),
    barcodeText: String(d.barcodeText || '').replace(/\s+/g, '').trim(),
    keywords: Array.isArray(d.keywords) ? d.keywords.map((x) => String(x || '').trim()).filter(Boolean) : [],
    summary: String(d.summary || '').trim()
  };
}

function formatFriendlyGeminiError(rawMsg, statusCode) {
  const msg = String(rawMsg || '').trim();
  if (statusCode === 429 || /quota|rate|resource_exhausted/i.test(msg)) {
    return 'Hệ thống nhận diện đang tạm quá tải lượt gọi, vui lòng đợi vài giây rồi thử lại.';
  }
  if (/api key|permission_denied|unauthenticated|api_key_invalid/i.test(msg)) {
    return 'Khóa kết nối nhận diện chưa hợp lệ hoặc chưa được cấu hình trên máy chủ.';
  }
  if (/not found|model/i.test(msg) && statusCode === 404) {
    return 'Mô hình nhận diện chưa khả dụng trên tài khoản hiện tại.';
  }
  if (!msg) {
    return 'Không thể nhận diện ảnh lúc này (mã lỗi ' + (statusCode || 500) + ').';
  }
  return 'Không thể nhận diện ảnh: ' + msg;
}

async function callGemini(model, apiKey, systemPrompt, userPrompt, mimeType, base64Data) {
  const cleanModel = String(model || 'gemini-3.5-flash-lite').trim();
  const baseHost = '[https://generativelanguage.googleapis.com](https://generativelanguage.googleapis.com)';
  const endpoint = baseHost + '/v1beta/models/' + encodeURIComponent(cleanModel) + ':generateContent';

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
          parts: [
            { text: userPrompt },
            {
              inlineData: {
                mimeType,
                data: base64Data
              }
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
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
    const err = new Error('Không đọc được thông tin rõ ràng từ ảnh, vui lòng chụp lại gần và đủ sáng hơn.');
    err.status = 502;
    throw err;
  }

  return JSON.parse(extractJsonText(textOut));
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Phương thức yêu cầu không được hỗ trợ.' });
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
    const mode = body.mode === 'product' ? 'product' : 'invoice';
    const rawImage = String(body.imageBase64 || '').trim();

    if (!rawImage) {
      return res.status(400).json({ ok: false, error: 'Chưa có dữ liệu ảnh gửi lên.' });
    }

    let mimeType = 'image/jpeg';
    let base64Data = rawImage;
    const match = rawImage.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (match) {
      mimeType = match[1];
      base64Data = match[2];
    }

    const systemPrompt =
      mode === 'invoice'
        ? [
            'Bạn là chuyên gia OCR đọc bảng kê xuất kho, toa hàng, phiếu giao hàng kho phân phối hàng tiêu dùng (FMCG) tại Việt Nam.',
            'Nhiệm vụ: Trích xuất TẤT CẢ các dòng sản phẩm trong ảnh ra JSON chuẩn, KHÔNG BỎ SÓT dòng nào, đúng thứ tự từ trên xuống dưới.',
            'Quy tắc bắt buộc:',
            '- Chỉ trả về JSON hợp lệ, không viết giải thích hay markdown.',
            '- Bỏ qua tiêu đề bảng, dòng nhóm nhà cung cấp, dòng Tổng cộng, chiết khấu, VAT, số trang, chữ ký.',
            '- BỎ QUA HOÀN TOÀN cột "Giá" và cột "Thành tiền". KHÔNG ghép giá tiền hay thành tiền vào trường "name".',
            '- Với bảng kê có các cột: TT | Mã SP | Tên hàng | Kiện | Lẻ | ĐVT | Lượng | Giá | Thành tiền | Q/c:',
            '  + "code": mã ở cột Mã SP, không có thì "".',
            '  + "name": CHỈ tên đầy đủ của hàng hóa (giữ nguyên quy cách trong tên nếu có, nối đủ nếu tên xuống 2 dòng).',
            '  + "cartons": số ở cột Kiện / Thùng (number; ô trống ghi 0).',
            '  + "oddQty": số ở cột Lẻ (number; ô trống ghi 0).',
            '  + "unit": đơn vị tính ở cột ĐVT (vd: "gói", "hộp", "chai", "lốc", "thùng").',
            '  + "qty": tổng số lượng ở cột Lượng (number; dấu chấm hàng nghìn kiểu VN như "2.000" là 2000).',
            '  + "packSize": số ở cột Q/c (number; không có ghi 0).',
            '- Với toa viết tay / toa không chia cột Kiện-Lẻ: nếu mua theo thùng/kiện thì điền cartons, nếu mua lẻ thì điền oddQty và qty.',
            '- "note": để "" nếu đọc rõ; chỉ ghi chú ngắn nếu số bị mờ hoặc bị che khuất.',
            'Cấu trúc JSON trả về:',
            '{',
            '  "docTitle": "Tên phiếu / khách hàng / mã chứng từ nếu thấy, không thì rỗng",',
            '  "items": [',
            '    { "code": "", "name": "", "cartons": 0, "oddQty": 0, "unit": "", "qty": 0, "packSize": 0, "note": "" }',
            '  ]',
            '}'
          ].join('\n')
        : [
            'Bạn là chuyên gia nhận diện hàng tiêu dùng, thực phẩm, dầu ăn, đồ uống và thùng hàng kho tại Việt Nam.',
            'Nhiệm vụ: Đọc kỹ chữ in trên bao bì/thùng/nhãn sản phẩm trong ảnh để tìm đúng mã hàng trong kho.',
            'Quy tắc bắt buộc:',
            '- Chỉ trả về JSON hợp lệ, không viết thêm giải thích.',
            '- Ưu tiên đọc chính xác: thương hiệu, tên sản phẩm, hương vị/phân loại, dung tích/khối lượng (ml, L, g, kg), quy cách đóng thùng và dãy số mã vạch nếu thấy.',
            '- keywords là mảng 4 đến 10 từ khóa ngắn (có dấu, không dấu, dung tích/khối lượng) để so khớp danh mục kho.',
            'Cấu trúc JSON trả về:',
            '{',
            '  "brand": "thương hiệu",',
            '  "productName": "tên đầy đủ sản phẩm",',
            '  "variant": "hương vị / phân loại nếu có",',
            '  "volumeOrWeight": "dung tích hoặc khối lượng nếu thấy",',
            '  "packSize": "quy cách đóng thùng nếu thấy hoặc rỗng",',
            '  "barcodeText": "dãy số mã vạch nếu thấy, không thì rỗng",',
            '  "keywords": ["tu khoa 1", "tu khoa 2"],',
            '  "summary": "mô tả ngắn 1 dòng bằng tiếng Việt về sản phẩm nhìn thấy"',
            '}'
          ].join('\n');

    const userPrompt =
      mode === 'invoice'
        ? 'Hãy đọc toàn bộ danh sách sản phẩm cùng số Kiện, Lẻ, ĐVT, Lượng và Q/c trên bảng kê này (bỏ qua Giá và Thành tiền) theo đúng JSON.'
        : 'Hãy nhận diện sản phẩm trong ảnh và trích xuất thông tin bao bì theo đúng cấu trúc JSON.';

    const modelsToTry = Array.from(new Set([
      process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
      'gemini-2.5-flash'
    ].filter(Boolean)));

    let parsed = null;
    let lastErr = null;

    for (let i = 0; i < modelsToTry.length; i++) {
      try {
        parsed = await callGemini(modelsToTry[i], apiKey, systemPrompt, userPrompt, mimeType, base64Data);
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
          : 'Không nhận diện được ảnh lúc này, vui lòng thử lại.'
      });
    }

    const normalized = mode === 'invoice'
      ? normalizeInvoiceData(parsed)
      : normalizeProductData(parsed);

    return res.status(200).json({ ok: true, mode, data: normalized });
  } catch (err) {
    const rawErr = String(err && err.message ? err.message : '');
    const friendlyErr = /parse URL|Invalid URL|fetch failed|NetworkError|ECONNRESET|ETIMEDOUT/i.test(rawErr)
      ? 'Lỗi đường truyền khi kết nối máy chủ nhận diện. Vui lòng kiểm tra mạng và thử lại.'
      : (rawErr || 'Lỗi xử lý trên máy chủ khi đọc ảnh.');

    return res.status(500).json({
      ok: false,
      error: friendlyErr
    });
  }
};

module.exports.config = {
  api: {
    bodyParser: {
      sizeLimit: '4mb'
    }
  }
};
