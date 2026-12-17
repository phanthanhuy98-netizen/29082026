// api/ai-scan.js — Vercel Serverless Function (Gemini OCR cho DMS ĐẠI ĐÔNG)
// Hỗ trợ:
// 1. mode = "invoice": Đọc chuẩn bảng kê có cột Mã SP, Tên hàng, Kiện, Lẻ, ĐVT, Lượng, Q/c (bỏ qua Giá/Thành tiền)
// 2. mode = "product": Nhận diện bao bì sản phẩm & đọc mã vạch gợi ý Top 5

const MODELS_FALLBACK = [
  process.env.GEMINI_MODEL || 'gemini-2.5-flash',
  'gemini-2.0-flash'
];

function parseDataUrl(input) {
  const raw = String(input || '').trim();
  const match = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (match) {
    return { mimeType: match[1], base64: match[2] };
  }
  return { mimeType: 'image/jpeg', base64: raw.replace(/^data:[^,]+,/, '') };
}

function parseVnNumber(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : 0;
  }
  const s = String(val || '').trim();
  if (!s) return 0;
  // Xử lý dấu chấm phân cách hàng nghìn của VN (vd: "2.000" -> 2000, "1.250" -> 1250)
  const cleaned = s
    .replace(/\s+/g, '')
    .replace(/\.(?=\d{3}(?:\D|$))/g, '')
    .replace(',', '.');
  const num = Number(cleaned.replace(/[^0-9.-]/g, ''));
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function stripJsonFences(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const firstBrace = s.indexOf('{');
  const lastBrace = s.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return s.slice(firstBrace, lastBrace + 1);
  }
  return s;
}

function cleanProductName(rawName, code) {
  let name = String(rawName || '').replace(/\s+/g, ' ').trim();
  if (code) {
    const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    name = name.replace(new RegExp('^' + escaped + '\\s*[-–:]?\\s*', 'i'), '');
  }
  // Cắt bỏ đuôi giá / thành tiền nếu vô tình dính vào tên
  name = name.replace(/\s+\d{1,3}(?:[.,]\d{3})+(?:\s+\d{1,3}(?:[.,]\d{3})+)+(?:\s+\d{1,3})?\s*$/, '');
  return name.trim();
}

function normalizeInvoiceData(rawData) {
  const docTitle = String(rawData && rawData.docTitle ? rawData.docTitle : '').trim();
  const rawItems = Array.isArray(rawData && rawData.items) ? rawData.items : [];

  const items = [];
  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i] || {};
    const code = String(it.code || '').trim();
    const name = cleanProductName(it.name || it.productName || '', code);
    if (!name && !code) continue;

    // Bỏ qua dòng tiêu đề nhóm hoặc dòng tổng cộng nếu AI lỡ đưa vào
    if (/^(tổng|tong\s*cong|cộng|ctcp|công\s*ty|trang\s*\d)/i.test(name) && !code) continue;

    let cartons = parseVnNumber(it.cartons);
    let oddQty = parseVnNumber(it.oddQty);
    let qty = parseVnNumber(it.qty);
    let packSize = parseVnNumber(it.packSize);
    const unit = String(it.unit || '').trim();
    let note = String(it.note || '').trim();

    // Nếu packSize chưa đọc được từ cột Q/c, thử rút từ tên hàng (vd: "30gói x 65gr", "24hộp x 65gr")
    if (packSize <= 1 && name) {
      const m = name.match(/(\d{1,3})\s*(?:gói|goi|hộp|hop|tô|to|ly|chai|lon|lốc|loc|cây|cay|bịch|bich|túi|tui)\s*(?:x|\*)/i);
      if (m) packSize = Number(m[1]) || 0;
    }

    // Đối chiếu toán học: Kiện * Q/c + Lẻ = Lượng (tự sửa lỗi "2.000" bị đọc thành "2")
    if (packSize > 1 && (cartons > 0 || oddQty > 0)) {
      const expectedTotal = Math.round((cartons * packSize + oddQty) * 100) / 100;
      if (qty <= 0) {
        qty = expectedTotal;
      } else if (Math.abs(qty - expectedTotal) > 0.01) {
        // Trường hợp điển hình: Lượng là 2.000 bị parse thành 2, trong khi 20 * 100 = 2000
        if (Math.abs(qty * 1000 - expectedTotal) <= 0.01) {
          qty = expectedTotal;
        } else {
          // Ưu tiên công thức Kiện * Q/c + Lẻ và ghi chú nhỏ để thủ kho liếc mắt kiểm tra
          qty = expectedTotal;
        }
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
      if (!note) note = 'Chưa đọc rõ số lượng, cần kiểm tra lại trên ảnh toa';
    }

    const rawLine = (code ? code + ' - ' : '') + name;

    items.push({
      code,
      name: name || code,
      cartons,
      oddQty,
      unit,
      qty,
      packSize: packSize > 1 ? packSize : 0,
      rawLine,
      note
    });
  }

  return { docTitle, items };
}

function normalizeProductData(rawData) {
  const d = rawData || {};
  const keywords = Array.isArray(d.keywords)
    ? d.keywords.map(x => String(x || '').trim()).filter(Boolean)
    : [];

  return {
    brand: String(d.brand || '').trim(),
    productName: String(d.productName || '').trim(),
    variant: String(d.variant || '').trim(),
    volumeOrWeight: String(d.volumeOrWeight || '').trim(),
    packSize: String(d.packSize || '').trim(),
    barcodeText: String(d.barcodeText || '').replace(/\s+/g, '').trim(),
    keywords,
    summary: String(d.summary || '').trim()
  };
}

function buildPrompt(mode) {
  if (mode === 'invoice') {
    return [
      'Bạn là chuyên gia OCR bóc tách bảng kê xuất hàng / toa hàng kho phân phối hàng tiêu dùng (FMCG) tại Việt Nam.',
      'Hãy đọc ảnh chụp bảng kê hoặc đơn hàng và trả về DUY NHẤT một JSON hợp lệ theo đúng cấu trúc sau:',
      '{',
      '  "docTitle": "Tiêu đề phiếu / tên khách hàng / mã phiếu nếu có (vd: CHINSU TIẾN HƯNG - THT-171226), để rỗng nếu không thấy",',
      '  "items": [',
      '    {',
      '      "code": "Mã SP ở cột Mã SP (vd: 02KK00313), để rỗng nếu không có",',
      '      "name": "CHỈ lấy tên đầy đủ của sản phẩm (kèm quy cách trong tên như 30gói x 65gr). TUYỆT ĐỐI KHÔNG ghép đơn giá, thành tiền, số kiện hay số lượng vào tên",',
      '      "cartons": 6,',
      '      "oddQty": 0,',
      '      "unit": "Đơn vị tính ở cột ĐVT (vd: gói, hộp, chai, lốc, thùng)",',
      '      "qty": 180,',
      '      "packSize": 30,',
      '      "note": "Để rỗng nếu đọc rõ; chỉ ghi chú ngắn nếu dòng bị mờ hoặc bị cắt khuất"',
      '    }',
      '  ]',
      '}',
      '',
      'QUY TẮC BẮT BUỘC:',
      '1. Với bảng kê có các cột TT | Mã SP | Tên hàng | Kiện | Lẻ | ĐVT | Lượng | Giá | Thành tiền | Q/c:',
      '   - "cartons" = số ở cột Kiện (hoặc Thùng). Nếu ô trống ghi 0.',
      '   - "oddQty" = số ở cột Lẻ. Nếu ô trống ghi 0.',
      '   - "qty" = số ở cột Lượng (tổng số lượng). LƯU Ý: dấu chấm ở số lớn như "2.000" là HAI NGHÌN (2000), KHÔNG phải 2.0.',
      '   - "packSize" = số ở cột Q/c (quy cách đóng thùng). Nếu không có cột Q/c thì lấy số gói/hộp/chai trong tên (vd "30gói x 65gr" -> 30). Nếu không có ghi 0.',
      '   - BỎ QUA HOÀN TOÀN cột "Giá" và cột "Thành tiền".',
      '2. Bỏ qua các dòng tiêu đề nhóm nhà cung cấp (vd: "45 | CTCP Hàng Tiêu Dùng Masan"), dòng tiêu đề cột, số trang và dòng "Tổng".',
      '3. Đọc đủ mọi dòng sản phẩm theo đúng thứ tự từ trên xuống dưới, kể cả dòng bị xuống 2 hàng trong cùng 1 ô tên hàng.',
      '4. Nếu là toa viết tay hoặc đơn không chia cột Kiện/Lẻ: điền số thùng vào cartons (nếu đơn vị là thùng/kiện) hoặc điền số lẻ vào oddQty và qty.',
      '5. Không trả về bất kỳ giải thích hay markdown nào ngoài JSON.'
    ].join('\n');
  }

  return [
    'Bạn là chuyên gia nhận diện sản phẩm hàng tiêu dùng (FMCG) trong kho phân phối Việt Nam.',
    'Hãy quan sát ảnh chụp sản phẩm / thùng carton và trả về DUY NHẤT một JSON hợp lệ theo cấu trúc:',
    '{',
    '  "brand": "Thương hiệu chính (vd: Kokomi, Omachi, Tường An, Nam Ngư, Hảo Hảo)",',
    '  "productName": "Tên sản phẩm tiếng Việt ngắn gọn, đúng nhãn",',
    '  "variant": "Hương vị / phân loại (vd: Tôm chua cay, Sườn hầm ngũ quả, Bò hầm)",',
    '  "volumeOrWeight": "Dung tích hoặc khối lượng in trên bao bì (vd: 65g, 500ml, 1L, 25kg)",',
    '  "packSize": "Quy cách đóng thùng nếu thấy (vd: 30 gói, 24 hộp, 12 chai)",',
    '  "barcodeText": "Dãy số mã vạch nếu nhìn rõ trong ảnh, nếu không để rỗng",',
    '  "keywords": ["từ khóa 1", "từ khóa 2", "từ khóa 3"],',
    '  "summary": "Mô tả 1 dòng ngắn gọn đầy đủ nhất (Thương hiệu + Tên + Vị + Trọng lượng)"',
    '}',
    'Không trả về bất kỳ văn bản nào ngoài JSON.'
  ].join('\n');
}

async function callGeminiModel(model, apiKey, prompt, mimeType, base64) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(apiKey);

  const generationConfig = {
    temperature: 0.1,
    responseMimeType: 'application/json'
  };

  // Tắt thinking trên Gemini 2.5 để tốc độ OCR cực nhanh (~2-4s), tránh timeout trên Vercel
  if (model.indexOf('gemini-2.5') === 0) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { text: prompt },
              {
                inlineData: {
                  mimeType: mimeType,
                  data: base64
                }
              }
            ]
          }
        ],
        generationConfig: generationConfig
      })
    });

    const data = await resp.json().catch(() => null);
    if (!resp.ok) {
      const msg = (data && data.error && data.error.message) ? data.error.message : ('HTTP ' + resp.status);
      const err = new Error(msg);
      err.status = resp.status;
      throw err;
    }

    const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
    const rawText = Array.isArray(parts) ? parts.map(p => p.text || '').join('').trim() : '';
    if (!rawText) {
      throw new Error('AI không trả về nội dung nhận diện.');
    }

    return JSON.parse(stripJsonFences(rawText));
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Chỉ hỗ trợ phương thức POST.' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      ok: false,
      error: 'Chưa cấu hình GEMINI_API_KEY trên Vercel (Settings -> Environment Variables).'
    });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const mode = body.mode === 'invoice' ? 'invoice' : 'product';
    const imageBase64 = body.imageBase64;

    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({ ok: false, error: 'Thiếu dữ liệu ảnh đầu vào.' });
    }

    const parsedImg = parseDataUrl(imageBase64);
    if (!parsedImg.base64 || parsedImg.base64.length < 100) {
      return res.status(400).json({ ok: false, error: 'Ảnh đầu vào không hợp lệ.' });
    }

    const prompt = buildPrompt(mode);
    let lastError = null;
    let parsedJson = null;

    const uniqueModels = Array.from(new Set(MODELS_FALLBACK.filter(Boolean)));
    for (let i = 0; i < uniqueModels.length; i++) {
      try {
        parsedJson = await callGeminiModel(uniqueModels[i], apiKey, prompt, parsedImg.mimeType, parsedImg.base64);
        break;
      } catch (err) {
        lastError = err;
        // Chỉ thử model dự phòng khi gặp lỗi model không tồn tại / quá tải tạm thời
        const st = err.status || 0;
        if (st !== 404 && st !== 429 && st !== 503 && st !== 500) {
          break;
        }
      }
    }

    if (!parsedJson) {
      const rawMsg = lastError && lastError.message ? lastError.message : 'Lỗi gọi Gemini API.';
      if (lastError && lastError.status === 429) {
        return res.status(429).json({ ok: false, error: 'API AI đang quá tải lượt gọi miễn phí, đợi 10–15 giây rồi chụp lại.' });
      }
      return res.status(502).json({ ok: false, error: 'Lỗi xử lý AI: ' + rawMsg });
    }

    const normalized = mode === 'invoice'
      ? normalizeInvoiceData(parsedJson)
      : normalizeProductData(parsedJson);

    return res.status(200).json({ ok: true, data: normalized });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: 'Lỗi hệ thống đọc ảnh: ' + (err && err.message ? err.message : 'Không xác định')
    });
  }
};
