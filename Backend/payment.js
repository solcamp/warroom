const express = require("express");
const crypto = require("crypto");
const pool = require("../db");
const { initiateStkPush } = require("../services/mpesa");

const router = express.Router();

const REGISTRATION_FEE = 100;

// Compare callback secret safely.
function validCallbackSecret(received) {
    const expected = process.env.MPESA_CALLBACK_SECRET;

    if (
        typeof expected !== "string" ||
        expected.length < 32 ||
        typeof received !== "string"
    ) {
        return false;
    }

    const expectedBuffer = Buffer.from(expected);
    const receivedBuffer = Buffer.from(received);

    return (
        expectedBuffer.length === receivedBuffer.length &&
        crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
    );
}

// START REGISTRATION PAYMENT
router.post("/registration/initiate", async (req, res) => {
    const { registrationToken } = req.body;

    if (
        typeof registrationToken !== "string" ||
        !/^[a-f0-9]{64}$/i.test(registrationToken)
    ) {
        return res.status(400).json({
            success: false,
            message: "A valid registration payment token is required."
        });
    }

    const tokenHash = crypto
        .createHash("sha256")
        .update(registrationToken)
        .digest("hex");

    let client;
    let paymentId;
    let phone;

    try {
        client = await pool.connect();
        await client.query("BEGIN");

        // Lock the token to prevent simultaneous payment requests.
        const tokenResult = await client.query(
            `SELECT
                rpt.user_id,
                u.phone
             FROM registration_payment_tokens rpt
             JOIN users u ON u.id = rpt.user_id
             WHERE rpt.token_hash = $1
               AND rpt.expires_at > NOW()
               AND rpt.used_at IS NULL
             FOR UPDATE OF rpt`,
            [tokenHash]
        );

        if (tokenResult.rows.length === 0) {
            await client.query("ROLLBACK");

            return res.status(400).json({
                success: false,
                message: "This registration payment link is invalid, expired or already used."
            });
        }

        const user = tokenResult.rows[0];
        phone = user.phone;

        // Prevent another STK request while one is pending.
        const existingPayment = await client.query(
            `SELECT id
             FROM payments
             WHERE user_id = $1
               AND payment_purpose = 'registration'
               AND payment_status = 'pending'
             LIMIT 1`,
            [user.user_id]
        );

        if (existingPayment.rows.length > 0) {
            await client.query("ROLLBACK");

            return res.status(409).json({
                success: false,
                message: "A registration payment is already being processed. Please check your phone."
            });
        }

        // Create a unique 12-character payment reference.
        const accountReference =
            "WR" + crypto.randomBytes(5).toString("hex").toUpperCase();

        const paymentResult = await client.query(
            `INSERT INTO payments (
                user_id,
                amount,
                currency,
                payment_method,
                payment_status,
                payment_purpose,
                account_reference,
                phone_number
             )
             VALUES ($1, $2, 'KES', 'mpesa', 'pending', 'registration', $3, $4)
             RETURNING id`,
            [
                user.user_id,
                REGISTRATION_FEE,
                accountReference,
                phone
            ]
        );

        paymentId = paymentResult.rows[0].id;

        await client.query("COMMIT");

        // Send the STK Push after saving the pending payment.
        const stkResponse = await initiateStkPush({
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
                stkResponse.checkoutRequestId,
                stkResponse.merchantRequestId,
                paymentId
            ]
        );

        return res.status(202).json({
            success: true,
            message: stkResponse.customerMessage ||
                "Payment request sent. Check your phone and enter your M-Pesa PIN.",
            paymentStatus: "pending",
            amount: REGISTRATION_FEE,
            currency: "KES"
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        if (paymentId) {
            await pool.query(
                `UPDATE payments
                 SET payment_status = 'failed',
                     result_description = $1
                 WHERE id = $2
                   AND payment_status = 'pending'`,
                [
                    "Could not initiate M-Pesa payment.",
                    paymentId
                ]
            ).catch(() => {});
        }

        console.error("Registration payment error:", error.message);

        return res.status(502).json({
            success: false,
            message: "We could not start the M-Pesa payment. Please try again."
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

// RECEIVE SAFARICOM STK PUSH CALLBACK
router.post("/callback/:secret", async (req, res) => {
    if (!validCallbackSecret(req.params.secret)) {
        return res.status(404).json({
            success: false,
            message: "Not found."
        });
    }

    const callback = req.body?.Body?.stkCallback;

    if (
        !callback ||
        typeof callback.CheckoutRequestID !== "string"
    ) {
        return res.status(400).json({
            success: false,
            message: "Invalid M-Pesa callback."
        });
    }

    const checkoutRequestId = callback.CheckoutRequestID;
    const resultCode = Number(callback.ResultCode);
    const resultDescription =
        String(callback.ResultDesc || "M-Pesa payment result").slice(0, 500);

    let client;

    try {
        client = await pool.connect();
        await client.query("BEGIN");

        const paymentResult = await client.query(
            `SELECT id, amount, payment_status
             FROM payments
             WHERE checkout_request_id = $1
             FOR UPDATE`,
            [checkoutRequestId]
        );

        if (paymentResult.rows.length === 0) {
            await client.query("ROLLBACK");

            // Acknowledge unknown callbacks so Safaricom does not keep retrying.
            return res.status(200).json({
                ResultCode: 0,
                ResultDesc: "Callback received."
            });
        }

        const payment = paymentResult.rows[0];

        // Make duplicate callbacks harmless.
        if (payment.payment_status !== "pending") {
            await client.query("COMMIT");

            return res.status(200).json({
                ResultCode: 0,
                ResultDesc: "Callback already processed."
            });
        }

        if (resultCode !== 0) {
            await client.query(
                `UPDATE payments
                 SET payment_status = 'failed',
                     result_code = $1,
                     result_description = $2
                 WHERE id = $3`,
                [resultCode, resultDescription, payment.id]
            );

            await client.query("COMMIT");

            return res.status(200).json({
                ResultCode: 0,
                ResultDesc: "Payment failure recorded."
            });
        }

        const metadata =
            callback.CallbackMetadata?.Item || [];

        const getMetadata = (name) =>
            metadata.find(item => item.Name === name)?.Value;

        const receipt = getMetadata("MpesaReceiptNumber");
        const paidAmount = Number(getMetadata("Amount"));
        const paidPhone = getMetadata("PhoneNumber");

        if (
            typeof receipt !== "string" ||
            !receipt.trim() ||
            !Number.isFinite(paidAmount) ||
            paidAmount !== Number(payment.amount)
        ) {
            await client.query(
                `UPDATE payments
                 SET payment_status = 'failed',
                     result_code = $1,
                     result_description = $2
                 WHERE id = $3`,
                [
                    resultCode,
                    "Payment confirmation details did not match the expected amount or receipt.",
                    payment.id
                ]
            );

            await client.query("COMMIT");

            return res.status(200).json({
                ResultCode: 0,
                ResultDesc: "Payment verification issue recorded."
            });
        }

        await client.query(
            `UPDATE payments
             SET payment_status = 'confirmed',
                 transaction_reference = $1,
                 result_code = $2,
                 result_description = $3
             WHERE id = $4`,
            [
                receipt.trim(),
                resultCode,
                resultDescription,
                payment.id
            ]
        );

        // Mark the registration payment token as used.
        await client.query(
            `UPDATE registration_payment_tokens
             SET used_at = NOW()
             WHERE user_id = (
                 SELECT user_id
                 FROM payments
                 WHERE id = $1
             )
             AND used_at IS NULL`,
            [payment.id]
        );

        await client.query("COMMIT");

        return res.status(200).json({
            ResultCode: 0,
            ResultDesc: "Payment confirmed."
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        console.error("M-Pesa callback error:", error.message);

        return res.status(500).json({
            ResultCode: 1,
            ResultDesc: "Callback processing failed."
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

module.exports = router;