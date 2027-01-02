const express = require("express");
const crypto = require("crypto");
const pool = require("../db");

const {
    normalizePhone,
    initiateStkPush
} = require("../services/mpesa");

const router = express.Router();

const REGISTRATION_FEE = 100;

// =====================================
// START REGISTRATION PAYMENT
// POST /api/payments/registration/stkpush
// =====================================

router.post("/registration/stkpush", async (req, res) => {
    const { registrationToken } = req.body;

    if (
        typeof registrationToken !== "string" ||
        !/^[a-f0-9]{64}$/i.test(registrationToken)
    ) {
        return res.status(400).json({
            success: false,
            message: "Invalid registration token."
        });
    }

    const tokenHash = crypto
        .createHash("sha256")
        .update(registrationToken)
        .digest("hex");

    try {
        const result = await pool.query(
            `SELECT
                t.id AS token_id,
                u.id AS user_id,
                u.phone
             FROM registration_payment_tokens t
             JOIN users u ON u.id = t.user_id
             WHERE t.token_hash = $1
               AND t.used_at IS NULL
               AND t.expires_at > NOW()
             LIMIT 1`,
            [tokenHash]
        );

        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                message: "Registration token expired or invalid."
            });
        }

        const member = result.rows[0];

        const existing = await pool.query(
            `SELECT id
             FROM payments
             WHERE user_id = $1
               AND payment_purpose = 'registration'
               AND payment_status = 'pending'
             LIMIT 1`,
            [member.user_id]
        );

        if (existing.rows.length > 0) {
            return res.status(409).json({
                success: false,
                message: "A registration payment is already pending."
            });
        }

        const phone = normalizePhone(member.phone);

        const payment = await pool.query(
            `INSERT INTO payments (
                user_id,
                amount,
                currency,
                payment_method,
                payment_status,
                phone_number,
                payment_purpose
             )
             VALUES ($1, $2, 'KES', 'mpesa', 'pending', $3, 'registration')
             RETURNING id`,
            [member.user_id, REGISTRATION_FEE, phone]
        );

        const paymentId = payment.rows[0].id;
        const accountReference = `WR${paymentId}`;

        await pool.query(
            `UPDATE payments
             SET account_reference = $1
             WHERE id = $2`,
            [accountReference, paymentId]
        );

        const stk = await initiateStkPush({
            phone,
            amount: REGISTRATION_FEE,
            accountReference,
            transactionDesc: "Warroom Registration"
        });

        await pool.query(
            `UPDATE payments
             SET checkout_request_id = $1,
                 merchant_request_id = $2
             WHERE id = $3`,
            [
                stk.checkoutRequestId,
                stk.merchantRequestId,
                paymentId
            ]
        );

        return res.status(200).json({
            success: true,
            message: stk.customerMessage ||
                "Check your phone to complete payment.",
            paymentId,
            amount: REGISTRATION_FEE,
            currency: "KES",
            paymentStatus: "pending"
        });

    } catch (error) {
        console.error("Registration payment error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to initiate registration payment."
        });
    }
});

// =====================================
// M-PESA PAYMENT CALLBACK
// POST /api/payments/mpesa/callback/:secret
// =====================================

router.post("/mpesa/callback/:secret", async (req, res) => {
    const expectedSecret = process.env.MPESA_CALLBACK_SECRET;
    const suppliedSecret = req.params.secret;

    if (
        !expectedSecret ||
        !suppliedSecret ||
        Buffer.byteLength(expectedSecret) !==
            Buffer.byteLength(suppliedSecret) ||
        !crypto.timingSafeEqual(
            Buffer.from(expectedSecret),
            Buffer.from(suppliedSecret)
        )
    ) {
        return res.status(403).json({
            success: false,
            message: "Unauthorized callback."
        });
    }

    const callback = req.body?.Body?.stkCallback;

    if (!callback?.CheckoutRequestID) {
        return res.status(200).json({
            ResultCode: 0,
            ResultDesc: "Callback received."
        });
    }

    try {
        const result = await pool.query(
            `SELECT id, user_id, amount, phone_number
             FROM payments
             WHERE checkout_request_id = $1
               AND payment_purpose = 'registration'
             LIMIT 1`,
            [callback.CheckoutRequestID]
        );

        if (result.rows.length === 0) {
            console.error("Unmatched M-Pesa callback.");
            return res.status(200).json({
                ResultCode: 0,
                ResultDesc: "Callback received."
            });
        }

        const payment = result.rows[0];

        if (Number(callback.ResultCode) !== 0) {
            await pool.query(
                `UPDATE payments
                 SET payment_status = 'failed',
                     result_code = $1,
                     result_description = $2
                 WHERE id = $3
                   AND payment_status = 'pending'`,
                [
                    Number(callback.ResultCode),
                    String(callback.ResultDesc || "Payment failed").slice(0, 250),
                    payment.id
                ]
            );

            return res.status(200).json({
                ResultCode: 0,
                ResultDesc: "Payment failure recorded."
            });
        }

        const items = callback.CallbackMetadata?.Item || [];

        const metadata = name =>
            items.find(item => item.Name === name)?.Value;

        const amount = Number(metadata("Amount"));
        const receipt = metadata("MpesaReceiptNumber");
        const paidPhone = metadata("PhoneNumber");

        if (
            amount !== Number(payment.amount) ||
            !receipt ||
            !paidPhone ||
            String(paidPhone) !== String(payment.phone_number)
        ) {
            console.error("Payment callback verification failed.");

            return res.status(200).json({
                ResultCode: 0,
                ResultDesc: "Callback received for verification."
            });
        }

        const client = await pool.connect();

        try {
            await client.query("BEGIN");

            const updated = await client.query(
                `UPDATE payments
                 SET payment_status = 'confirmed',
                     transaction_reference = $1,
                     result_code = 0,
                     result_description = 'Payment successful'
                 WHERE id = $2
                   AND payment_status = 'pending'
                 RETURNING id`,
                [receipt, payment.id]
            );

            if (updated.rows.length > 0) {
                await client.query(
                    `UPDATE registration_payment_tokens
                     SET used_at = NOW()
                     WHERE id = (
                         SELECT id
                         FROM registration_payment_tokens
                         WHERE user_id = $1
                           AND used_at IS NULL
                         ORDER BY created_at DESC
                         LIMIT 1
                     )`,
                    [payment.user_id]
                );
            }

            await client.query("COMMIT");

        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally {
            client.release();
        }

        return res.status(200).json({
            ResultCode: 0,
            ResultDesc: "Payment processed."
        });

    } catch (error) {
        console.error("M-Pesa callback error:", error.message);

        return res.status(200).json({
            ResultCode: 0,
            ResultDesc: "Callback received."
        });
    }
});

module.exports = router;