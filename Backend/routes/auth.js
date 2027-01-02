const express = require("express");
const bcrypt = require("bcrypt");
const crypto = require("crypto");
const pool = require("../db");
const { normalizePhone } = require("../services/mpesa");

const router = express.Router();

const allowedSkills = [
    "Technology",
    "Photography",
    "Communication",
    "Leadership",
    "Creativity",
    "Digital Marketing",
    "Business",
    "Other"
];

// REGISTER A NEW WARROOM MEMBER
router.post("/register", async (req, res) => {
    const {
        fullname,
        email,
        phone,
        password,
        confirmPassword,
        skills
    } = req.body;

    // Validate required fields
    if (
        typeof fullname !== "string" ||
        typeof email !== "string" ||
        typeof phone !== "string" ||
        typeof password !== "string" ||
        !Array.isArray(skills) ||
        skills.length === 0
    ) {
        return res.status(400).json({
            success: false,
            message: "Please complete all registration fields."
        });
    }

    const cleanName = fullname.trim();
    const cleanEmail = email.trim().toLowerCase();

    // Validate full name
    if (cleanName.length < 2 || cleanName.length > 150) {
        return res.status(400).json({
            success: false,
            message: "Please enter a valid full name."
        });
    }

    // Validate email
    if (
        cleanEmail.length > 255 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)
    ) {
        return res.status(400).json({
            success: false,
            message: "Please enter a valid email address."
        });
    }

    // Validate password
    if (password.length < 8 || password.length > 72) {
        return res.status(400).json({
            success: false,
            message: "Password must contain between 8 and 72 characters."
        });
    }

    if (
        confirmPassword !== undefined &&
        confirmPassword !== password
    ) {
        return res.status(400).json({
            success: false,
            message: "Your passwords do not match."
        });
    }

    // Validate skills
    const cleanSkills = [...new Set(skills)];

    if (
        cleanSkills.some(
            skill =>
                typeof skill !== "string" ||
                !allowedSkills.includes(skill)
        )
    ) {
        return res.status(400).json({
            success: false,
            message: "One or more selected skills are invalid."
        });
    }

    // Validate Kenyan phone number
    let cleanPhone;

    try {
        cleanPhone = normalizePhone(phone);
    } catch (error) {
        return res.status(400).json({
            success: false,
            message: error.message
        });
    }

    let client;

    try {
        client = await pool.connect();

        const passwordHash = await bcrypt.hash(password, 12);

        // Generate a secure one-time payment authorization token
        const registrationToken = crypto.randomBytes(32).toString("hex");

        // Store only the token hash in the database
        const tokenHash = crypto
            .createHash("sha256")
            .update(registrationToken)
            .digest("hex");

        await client.query("BEGIN");

        // Create member account
        const userResult = await client.query(
            `INSERT INTO users
                (fullname, email, phone, password_hash)
             VALUES ($1, $2, $3, $4)
             RETURNING id, fullname, email, phone, account_status`,
            [
                cleanName,
                cleanEmail,
                cleanPhone,
                passwordHash
            ]
        );

        const user = userResult.rows[0];

        // Save membership application
        await client.query(
            `INSERT INTO applications
                (user_id, skills)
             VALUES ($1, $2)`,
            [user.id, cleanSkills]
        );

        // Save temporary payment authorization
        await client.query(
            `INSERT INTO registration_payment_tokens
                (user_id, token_hash, expires_at)
             VALUES ($1, $2, NOW() + INTERVAL '30 minutes')`,
            [user.id, tokenHash]
        );

        await client.query("COMMIT");

        return res.status(201).json({
            success: true,
            message: "Your account has been created. Continue to the KES 100 registration payment.",
            user: {
                id: user.id,
                fullname: user.fullname,
                email: user.email,
                phone: user.phone,
                accountStatus: user.account_status
            },
            registrationFee: 100,
            currency: "KES",
            paymentStatus: "pending",
            registrationToken
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "An account with this email or phone number already exists."
            });
        }

        console.error("Warroom registration error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Registration could not be completed. Please try again."
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

module.exports = router;