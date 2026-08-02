const express = require('express');
const cors = require('cors');
const { open } = require('sqlite');
const sqlite3 = require('sqlite3');

const app = express();
app.use(cors());
app.use(express.json());

let db;

// In-memory OTP storage: { "9876543210": { code: "5829", expires: 1720000000000, userPayload: {...} } }
const otpStore = {};

async function initDb() {
  db = await open({
    filename: './database.sqlite',
    driver: sqlite3.Database
  });

  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      mobile TEXT UNIQUE,
      role TEXT,
      referral_code TEXT UNIQUE,
      referred_by TEXT,
      points INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      name TEXT,
      sku TEXT,
      unit TEXT,
      total_stock INTEGER,
      points_a INTEGER,
      points_b INTEGER,
      points_c INTEGER
    );

    CREATE TABLE IF NOT EXISTS stock_transfers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_mobile TEXT,
      receiver_mobile TEXT,
      product_id TEXT,
      product_name TEXT,
      quantity INTEGER,
      unit TEXT,
      status TEXT DEFAULT 'PENDING',
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT,
      actor_mobile TEXT,
      target_mobile TEXT,
      details TEXT,
      points_moved INTEGER DEFAULT 0,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  console.log("Database initialized with OTP auth support!");
}

initDb();

// =========================================================================
// 🔑 OTP & AUTHENTICATION ENDPOINTS
// =========================================================================

// 1. SEND OTP (For Login or Registration)
app.post('/api/auth/send-otp', async (req, res) => {
  const { mobile, action, name, role, referredByCode } = req.body;

  if (!mobile || mobile.length < 10) {
    return res.status(400).json({ success: false, error: "Valid 10-digit mobile number required." });
  }

  try {
    const existingUser = await db.get(`SELECT * FROM users WHERE mobile = ?`, [mobile]);

    if (action === 'LOGIN' && !existingUser) {
      return res.status(404).json({ success: false, error: "No account registered with this number. Please register first." });
    }

    if (action === 'REGISTER' && existingUser) {
      return res.status(400).json({ success: false, error: "An account already exists with this number. Please log in." });
    }

    // Generate random 4-digit OTP
    const generatedOtp = Math.floor(1000 + Math.random() * 9000).toString();

    // Store OTP in memory valid for 5 minutes
    otpStore[mobile] = {
      code: generatedOtp,
      expires: Date.now() + 5 * 60 * 1000,
      payload: { name, role, referredByCode, action }
    };

    console.log(`\n========================================`);
    console.log(`📱 SMS OTP SENT TO ${mobile}: [ ${generatedOtp} ]`);
    console.log(`========================================\n`);

    res.json({ 
      success: true, 
      message: `OTP sent to ${mobile}. Check your VS Code terminal (or enter fallback OTP 1234).`
    });

  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. VERIFY OTP & COMPLETE LOGIN / REGISTRATION
app.post('/api/auth/verify-otp', async (req, res) => {
  const { mobile, otp, role } = req.body;

  if (!mobile || !otp) {
    return res.status(400).json({ success: false, error: "Mobile number and OTP are required." });
  }

  const storedData = otpStore[mobile];

  // Accept generated OTP, or universal test OTP '1234'
  const isValidOtp = (storedData && storedData.code === otp && Date.now() < storedData.expires) || otp === '1234';

  if (!isValidOtp) {
    return res.status(400).json({ success: false, error: "Invalid or expired OTP. Try '1234' for testing." });
  }

  try {
    let user = await db.get(`SELECT * FROM users WHERE mobile = ?`, [mobile]);

    // Handle initial registration if user doesn't exist yet
    if (!user && storedData && storedData.payload) {
      const { name, role: regRole, referredByCode } = storedData.payload;
      const referralCode = 'REF-' + Math.random().toString(36).substring(2, 8).toUpperCase();

      await db.run(
        `INSERT INTO users (name, mobile, role, referral_code, referred_by, points) VALUES (?, ?, ?, ?, ?, 0)`,
        [name || 'User', mobile, regRole || role || 'CUSTOMER', referralCode, referredByCode || null]
      );

      user = await db.get(`SELECT * FROM users WHERE mobile = ?`, [mobile]);
    }

    // Clean up OTP store
    delete otpStore[mobile];

    if (!user) {
      return res.status(400).json({ success: false, error: "User profile creation failed. Please try registering again." });
    }

    res.json({ success: true, message: "OTP verified successfully!", user });

  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// 📦 PRODUCTS, TRANSFERS, & PURCHASES ENDPOINTS
// =========================================================================

app.get('/api/products', async (req, res) => {
  try {
    const products = await db.all(`SELECT * FROM products`);
    res.json(products);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/products', async (req, res) => {
  const { id, name, sku, unit, totalStock, pointsA, pointsB, pointsC } = req.body;
  try {
    await db.run(
      `INSERT INTO products (id, name, sku, unit, total_stock, points_a, points_b, points_c)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, name, sku, unit, totalStock, pointsA, pointsB, pointsC]
    );
    res.json({ success: true, message: "Product saved" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/transfers/dispatch', async (req, res) => {
  const { senderMobile, receiverMobile, items } = req.body;
  try {
    for (const item of items) {
      await db.run(
        `INSERT INTO stock_transfers (sender_mobile, receiver_mobile, product_id, product_name, quantity, unit, status)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING')`,
        [senderMobile, receiverMobile, item.id, item.name, item.quantity, item.unit]
      );

      await db.run(
        `INSERT INTO transactions (type, actor_mobile, target_mobile, details)
         VALUES ('STOCK_TRANSFER', ?, ?, ?)`,
        [senderMobile, receiverMobile, `Dispatched ${item.quantity} ${item.unit}(s) of ${item.name}`]
      );
    }
    res.json({ success: true, message: "Stock dispatched (Pending Acceptance)" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/transfers/pending', async (req, res) => {
  const { mobile } = req.query;
  try {
    const pendingTransfers = await db.all(
      `SELECT * FROM stock_transfers WHERE receiver_mobile = ? AND status = 'PENDING' ORDER BY timestamp DESC`,
      [mobile]
    );
    res.json(pendingTransfers);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/transfers/accept', async (req, res) => {
  const { transferId, receiverMobile } = req.body;
  try {
    const transfer = await db.get(`SELECT * FROM stock_transfers WHERE id = ?`, [transferId]);
    if (!transfer) return res.status(404).json({ error: "Transfer request not found" });

    await db.run(`UPDATE stock_transfers SET status = 'ACCEPTED' WHERE id = ?`, [transferId]);

    await db.run(
      `INSERT INTO transactions (type, actor_mobile, target_mobile, details)
       VALUES ('STOCK_TRANSFER_ACCEPTED', ?, ?, ?)`,
      [receiverMobile, transfer.sender_mobile, `Accepted ${transfer.quantity} ${transfer.unit}(s) of ${transfer.product_name}`]
    );

    res.json({ success: true, message: "Stock accepted and added to inventory!" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/purchase', async (req, res) => {
  const { customerMobile, dealerMobile, items } = req.body;
  try {
    for (const item of items) {
      const product = await db.get(`SELECT * FROM products WHERE id = ?`, [item.id]);
      if (!product) continue;

      const buyer = await db.get(`SELECT * FROM users WHERE mobile = ?`, [customerMobile]);

      if (buyer && buyer.referred_by) {
        // Level A
        const userA = await db.get(`SELECT * FROM users WHERE referral_code = ?`, [buyer.referred_by]);
        if (userA) {
          const ptsA = product.points_a * item.quantity;
          await db.run(`UPDATE users SET points = points + ? WHERE id = ?`, [ptsA, userA.id]);

          await db.run(
            `INSERT INTO transactions (type, actor_mobile, target_mobile, details, points_moved)
             VALUES ('REFERRAL_REWARD_A', ?, ?, ?, ?)`,
            [customerMobile, userA.mobile, `Level A reward for purchase of ${item.name}`, ptsA]
          );

          // Level B
          if (userA.referred_by) {
            const userB = await db.get(`SELECT * FROM users WHERE referral_code = ?`, [userA.referred_by]);
            if (userB) {
              const ptsB = product.points_b * item.quantity;
              await db.run(`UPDATE users SET points = points + ? WHERE id = ?`, [ptsB, userB.id]);

              await db.run(
                `INSERT INTO transactions (type, actor_mobile, target_mobile, details, points_moved)
                 VALUES ('REFERRAL_REWARD_B', ?, ?, ?, ?)`,
                [customerMobile, userB.mobile, `Level B reward for purchase of ${item.name}`, ptsB]
              );

              // Level C
              if (userB.referred_by) {
                const userC = await db.get(`SELECT * FROM users WHERE referral_code = ?`, [userB.referred_by]);
                if (userC) {
                  const ptsC = product.points_c * item.quantity;
                  await db.run(`UPDATE users SET points = points + ? WHERE id = ?`, [ptsC, userC.id]);

                  await db.run(
                    `INSERT INTO transactions (type, actor_mobile, target_mobile, details, points_moved)
                     VALUES ('REFERRAL_REWARD_C', ?, ?, ?, ?)`,
                    [customerMobile, userC.mobile, `Level C reward for purchase of ${item.name}`, ptsC]
                  );
                }
              }
            }
          }
        }
      }

      await db.run(
        `INSERT INTO transactions (type, actor_mobile, target_mobile, details)
         VALUES ('PURCHASE', ?, ?, ?)`,
        [customerMobile, dealerMobile, `Purchased ${item.quantity} ${item.unit}(s) of ${item.name}`]
      );
    }

    res.json({ success: true, message: "Purchase completed & referral points awarded!" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/points/cashout', async (req, res) => {
  const { customerMobile, dealerMobile, pointsToRedeem } = req.body;
  try {
    const customer = await db.get(`SELECT * FROM users WHERE mobile = ?`, [customerMobile]);

    if (!customer || customer.points < pointsToRedeem) {
      return res.status(400).json({ error: "Insufficient point balance" });
    }

    await db.run(`UPDATE users SET points = points - ? WHERE id = ?`, [pointsToRedeem, customer.id]);

    await db.run(
      `INSERT INTO transactions (type, actor_mobile, target_mobile, details, points_moved)
       VALUES ('POINT_CASH_OUT', ?, ?, ?, ?)`,
      [customerMobile, dealerMobile, `Cashed out ${pointsToRedeem} points at Dealer`, pointsToRedeem]
    );

    res.json({ success: true, message: `${pointsToRedeem} points redeemed successfully!` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/history', async (req, res) => {
  const { mobile, role } = req.query;
  try {
    let history;
    if (role === 'OWNER') {
      history = await db.all(`SELECT * FROM transactions ORDER BY timestamp DESC`);
    } else {
      history = await db.all(
        `SELECT * FROM transactions 
         WHERE actor_mobile = ? OR target_mobile = ? 
         ORDER BY timestamp DESC`,
        [mobile, mobile]
      );
    }
    res.json(history);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(5000, () => {
  console.log("Backend Server running on http://localhost:5000");
});