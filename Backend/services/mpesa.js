const BASE_URL =
    process.env.MPESA_ENV === "production"
        ? "https://api.safaricom.co.ke"
        : "https://sandbox.safaricom.co.ke";

// Generate a Nairobi-time timestamp for Daraja.
function getMpesaTimestamp() {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Africa/Nairobi",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23"
    }).formatToParts(new Date());

    const values = {};

    for (const part of parts) {
        values[part.type] = part.value;
    }

    return (
        values.year +
        values.month +
        values.day +
        values.hour +
        values.minute +
        values.second
    );
}

// Get Daraja OAuth access token.
async function getAccessToken() {
    const key = process.env.MPESA_CONSUMER_KEY;
    const secret = process.env.MPESA_CONSUMER_SECRET;

    if (!key || !secret) {
        throw new Error("M-Pesa credentials are missing.");
    }

    const credentials = Buffer
        .from(`${key}:${secret}`)
        .toString("base64");

    const response = await fetch(
        `${BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
        {
            method: "GET",
            headers: {
                Authorization: `Basic ${credentials}`
            },
            signal: AbortSignal.timeout(20000)
        }
    );

    const data = await response.json();

    if (!response.ok || !data.access_token) {
        throw new Error("Unable to authenticate with Daraja.");
    }

    return data.access_token;
}

// Normalize Kenyan phone numbers to 254XXXXXXXXX.
function normalizePhone(phone) {
    let cleaned = String(phone).replace(/[\s+-]/g, "");

    if (/^0[17]\d{8}$/.test(cleaned)) {
        cleaned = "254" + cleaned.substring(1);
    } else if (/^[17]\d{8}$/.test(cleaned)) {
        cleaned = "254" + cleaned;
    }

    if (!/^254[17]\d{8}$/.test(cleaned)) {
        throw new Error("Enter a valid Kenyan M-Pesa phone number.");
    }

    return cleaned;
}

// Initiate an STK Push for either Paybill or Till.
async function initiateStkPush({
    phone,
    amount,
    accountReference,
    transactionDesc = "Warroom Pay"
}) {
    const accountType = (
        process.env.MPESA_ACCOUNT_TYPE || "paybill"
    ).toLowerCase();

    const businessShortCode = process.env.MPESA_SHORTCODE;
    const passkey = process.env.MPESA_PASSKEY;
    const callbackUrl = process.env.MPESA_CALLBACK_URL;

    if (!["paybill", "till"].includes(accountType)) {
        throw new Error("MPESA_ACCOUNT_TYPE must be paybill or till.");
    }

    if (!businessShortCode || !passkey || !callbackUrl) {
        throw new Error("M-Pesa payment configuration is incomplete.");
    }

    if (!callbackUrl.startsWith("https://")) {
        throw new Error("M-Pesa callback must use public HTTPS.");
    }

    if (!Number.isSafeInteger(Number(amount)) || Number(amount) < 1) {
        throw new Error("Payment amount must be a whole number greater than zero.");
    }

    if (
        typeof accountReference !== "string" ||
        !accountReference.trim()
    ) {
        throw new Error("A payment account reference is required.");
    }

    const formattedPhone = normalizePhone(phone);
    const timestamp = getMpesaTimestamp();

    const reference = accountReference
        .trim()
        .replace(/[^a-zA-Z0-9]/g, "")
        .slice(0, 12);

    if (!reference) {
        throw new Error("The payment account reference is invalid.");
    }

    const description = String(transactionDesc)
        .trim()
        .replace(/[^a-zA-Z0-9 ]/g, "")
        .slice(0, 13) || "Warroom Pay";

    // Paybill: PartyB is the Paybill shortcode.
    // Till: PartyB is the Till number; BusinessShortCode is
    // the Store/Head Office shortcode linked to the Daraja app.
    const partyB = accountType === "till"
        ? process.env.MPESA_TILL_NUMBER
        : businessShortCode;

    if (!partyB) {
        throw new Error("MPESA_TILL_NUMBER is required for Till payments.");
    }

    const transactionType = accountType === "till"
        ? "CustomerBuyGoodsOnline"
        : "CustomerPayBillOnline";

    const password = Buffer
        .from(`${businessShortCode}${passkey}${timestamp}`)
        .toString("base64");

    const token = await getAccessToken();

    const payload = {
        BusinessShortCode: businessShortCode,
        Password: password,
        Timestamp: timestamp,
        TransactionType: transactionType,
        Amount: Number(amount),
        PartyA: formattedPhone,
        PartyB: partyB,
        PhoneNumber: formattedPhone,
        CallBackURL: callbackUrl,
        AccountReference: reference,
        TransactionDesc: description
    };

    const response = await fetch(
        `${BASE_URL}/mpesa/stkpush/v1/processrequest`,
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(30000)
        }
    );

    const data = await response.json();

    if (!response.ok || data.ResponseCode !== "0") {
        throw new Error(
            data.errorMessage ||
            data.ResponseDescription ||
            "M-Pesa payment request failed."
        );
    }

    return {
        checkoutRequestId: data.CheckoutRequestID,
        merchantRequestId: data.MerchantRequestID,
        customerMessage: data.CustomerMessage
    };
}

module.exports = {
    normalizePhone,
    getAccessToken,
    initiateStkPush
};
