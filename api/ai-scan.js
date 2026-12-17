// api/ai-scan.js — Vercel Serverless Function
// Xử lý nhận diện AI cho:
//   1) mode: "invoice" -> Đọc ảnh Toa hàng / Bảng kê / Phiếu xuất kho
//   2) mode: "product" -> Đọc ảnh bao bì/thùng sản phẩm để gợi ý mã SP trong kho

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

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
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const mode = body.mode === 'product' ? 'product' : 'invoice';
    const rawImage = String(body.imageBase64 || '').trim();

    if (!rawImage) {
      return res.status(400).json({ ok: false, error: 'Thiếu dữ liệu hình ảnh gửi lên.' });
    }

    // Tách mimeType và phần base64 thuần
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
            'Bạn là chuyên gia OCR đọc toa hàng, bảng kê xuất kho, phiếu giao hàng bằng tiếng Việt.',
            'Nhiệm vụ: Trích xuất TẤT CẢ các dòng hàng hóa trong ảnh ra JSON chuẩn, KHÔNG BỎ SÓT dòng nào.',
            'Quy tắc bắt buộc:',
            '- Chỉ trả về JSON hợp lệ, không viết thêm giải thích hay markdown.',
            '- Bỏ qua các dòng tiêu đề bảng, dòng tổng cộng, chiết khấu, VAT, tiền chữ, chữ ký.',
            '- Giữ nguyên chữ gốc ở trường rawLine để nhân viên đối chiếu.',
            '- Nếu dòng có mã hàng (ví dụ: SP001, DA1L, 893...) thì điền vào code, nếu không có để chuỗi rỗng "".',
            '- qty phải là SỐ (number). Nếu toa ghi số lượng bị mờ/khó chắc chắn, vẫn ước lượng số gần nhất và ghi cảnh báo vào note (ví dụ: "Số hơi mờ, cần xem lại ảnh gốc").',
            '- unit là đơn vị tính trên toa (ví dụ: "thùng", "lốc", "chai", "can", "gói", "hộp", "cái", "kg", "lít"...); nếu không ghi thì để "".',
            'Cấu trúc JSON trả về:',
            '{',
            '  "docTitle": "Số phiếu / tên khách / ngày nếu thấy, không thì chuỗi rỗng",',
            '  "items": [',
            '    { "rawLine": "nguyên văn dòng hàng", "code": "", "name": "tên hàng", "qty": 1, "unit": "", "note": "" }',
            '  ]',
            '}'
          ].join('\n')
        : [
            'Bạn là chuyên gia nhận diện hàng tiêu dùng, thực phẩm, dầu ăn, đồ uống và thùng hàng kho tại Việt Nam.',
            'Nhiệm vụ: Đọc kỹ chữ in trên bao bì/thùng/nhãn sản phẩm trong ảnh để giúp tìm đúng mã hàng trong kho.',
            'Quy tắc bắt buộc:',
            '- Chỉ trả về JSON hợp lệ, không viết thêm giải thích.',
            '- Ưu tiên đọc chính xác: thương hiệu, tên sản phẩm, hương vị/phân loại, dung tích/khối lượng (ml, L, g, kg), quy cách đóng gói nếu có trên thùng (12 chai, 24 lon, 30 gói...), và dãy số mã vạch nếu nhìn thấy.',
            '- keywords là mảng 4 đến 10 từ khóa ngắn (tiếng Việt không dấu và có dấu, số dung tích/khối lượng) để so khớp với danh mục kho.',
            'Cấu trúc JSON trả về:',
            '{',
            '  "brand": "thương hiệu",',
            '  "productName": "tên đầy đủ sản phẩm",',
            '  "variant": "hương vị / phân loại nếu có",',
            '  "volumeOrWeight": "ví dụ 1L, 500ml, 25kg",',
            '  "packSize": "ví dụ 12 chai/thùng hoặc rỗng",',
            '  "barcodeText": "dãy số mã vạch nếu thấy, không thì rỗng",',
            '  "keywords": ["tu khoa 1", "tu khoa 2"],',
            '  "summary": "mô tả ngắn 1 dòng về sản phẩm nhìn thấy"',
            '}'
          ].join('\n');

    const userPrompt =
      mode === 'invoice'
        ? 'Hãy đọc toàn bộ danh sách hàng hóa và số lượng trên ảnh toa hàng / bảng kê này theo đúng cấu trúc JSON.'
        : 'Hãy nhận diện sản phẩm trong ảnh và trích xuất thông tin bao bì theo đúng cấu trúc JSON.';

    const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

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
          responseMimeType: 'application/json'
        }
      })
    });

    const geminiJson = await geminiRes.json();

    if (!geminiRes.ok) {
      const msg = geminiJson?.error?.message || `Lỗi gọi Gemini API (${geminiRes.status})`;
      return res.status(502).json({ ok: false, error: msg });
    }

    const textOut =
      geminiJson?.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || '')
        .join('')
        .trim() || '';

    if (!textOut) {
      return res.status(502).json({ ok: false, error: 'AI không trả về dữ liệu đọc được từ ảnh.' });
    }

    // Dọn dẹp phòng trường hợp model bọc ```json ... ```
    const cleaned = textOut.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();
    const parsed = JSON.parse(cleaned);

    return res.status(200).json({ ok: true, mode, data: parsed });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: 'Lỗi xử lý máy chủ quét ảnh: ' + (err && err.message ? err.message : 'Không xác định')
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
