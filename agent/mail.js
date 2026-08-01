// Mail saliente — Gmail con app password (SMTP_USER / SMTP_PASS en .env)
import nodemailer from 'nodemailer'

let transporter = null
export function mailDisponible() {
  return Boolean(process.env.SMTP_USER && process.env.SMTP_PASS)
}

function getTransporter() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT || 465),
      secure: true,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    })
  }
  return transporter
}

export async function enviarMail({ para, asunto, cuerpo }) {
  if (!mailDisponible()) throw new Error('mail no configurado (falta SMTP_USER/SMTP_PASS en .env)')
  const info = await getTransporter().sendMail({
    from: `"Orion" <${process.env.SMTP_USER}>`,
    to: para,
    subject: asunto,
    text: cuerpo,
  })
  return info.messageId
}
