// Retired Vercel route. All current forms use the protected Cloud Function.
export default function handler(_req, res) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(410).json({ ok: false });
}
