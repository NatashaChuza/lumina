const nodemailer = require("nodemailer");

// Two ways to send the order emails:
//
// 1. Brevo (recommended on Render). Sends over the normal web connection, so
//    it works even where email ports are blocked (Render's free plan blocks
//    them). Set BREVO_API_KEY. The sender is BREVO_SENDER, or EMAIL_USER if
//    that is empty; it must be a sender you verified in Brevo.
//
// 2. SMTP (Zoho by default), used when BREVO_API_KEY is not set:
//    EMAIL_HOST=smtp.zoho.com   (smtp.zoho.eu for EU accounts)
//    EMAIL_PORT=465             (try 587 if 465 times out)
const port = Number(process.env.EMAIL_PORT || 465);

const smtp = nodemailer.createTransport({
    host: process.env.EMAIL_HOST || "smtp.zoho.com",
    port,
    secure: port === 465,
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
    },
    // Fail fast instead of hanging for minutes when the mail server can't be reached.
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000
});

const toList = (to) => String(to || "").split(",").map((s) => s.trim()).filter(Boolean).map((email) => ({ email }));

async function sendWithBrevo({ to, subject, text, html }) {
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": process.env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
            sender: { name: "Lumina", email: process.env.BREVO_SENDER || process.env.EMAIL_USER },
            to: toList(to),
            subject,
            ...(html ? { htmlContent: html } : { textContent: text || " " }),
        }),
        signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`Brevo ${res.status}: ${body.slice(0, 300)}`);
    }
    return res.json().catch(() => ({}));
}

// Same shape as nodemailer's transporter, so existing code keeps working.
module.exports = {
    sendMail: (msg) => (process.env.BREVO_API_KEY ? sendWithBrevo(msg) : smtp.sendMail(msg)),
};
