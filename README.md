# Batch Drive Pot App

Node.js web app để batch ghép cây vào chậu:
- Folder 1: ảnh cây
- Folder 2: ảnh chậu
- App tạo folder output mới trên Google Drive
- Upload toàn bộ ảnh kết quả lên folder output

## Cài đặt

```bash
npm install
cp .env.example .env
```

Điền biến môi trường trong `.env`.

## Google OAuth

Tạo OAuth client loại **Web application** trong Google Cloud Console.

Authorized JavaScript origins:
- `http://localhost:3000`

Authorized redirect URIs:
- `http://localhost:3000/auth/google/callback`

Enable:
- Google Drive API

## Chạy app

```bash
npm run dev
```

Mở:
- http://localhost:3000

## Ghi chú

- Bản này dùng link folder Drive làm input.
- Bản này có progress in-memory, phù hợp để bắt đầu nhanh.
- Nếu muốn scale lớn, nên thêm queue + database + retry policy.
