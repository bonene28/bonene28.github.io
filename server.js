"use strict";

/*
============================================================
ALBERTO MARKETPLACE TOKEN (AMT)
PI TESTNET BACKEND
FULL SERVER VERSION 2.5.2

IMPORTANT:
- TESTNET ONLY
- AMT application ledger wallet only
- Generated AMT- address is NOT a Pi/Stellar blockchain wallet
- Pi authentication is verified server-side
- Mining rewards are application-ledger accounting
- Airdrop is application-ledger accounting
- AMT transfers are application-ledger accounting
- Staking is application-ledger accounting
- Marketplace payments use Pi Testnet Payments API
- NO MAINNET VALUE IS CLAIMED

VERSION 2.5.0:
- Preserved all existing Pioneer records
- Preserved all existing AMT balances
- Preserved all existing mining sessions
- Preserved all existing ledger history
- Preserved reward/mining/staking logic
- Added verified Pi Testnet wallet address to auth response
- Added verified Pi Testnet wallet address to profile response
- Added verified Pi Testnet wallet address to wallet response
- AMT ledger address remains separate from Pi wallet address
- FIXED: Explicitly return referralCode (= username) for every Pioneer
  in /api/auth/verify, /api/profile, /api/wallet, and /api/referral/status
- CHANGED: Default airdrop amount from 1 AMT to 100 AMT
- CHANGED: Airdrop is ONE-TIME only
- CHANGED: Global 48-hour wait for EVERYONE (new and old users) before claim
- CHANGED: New airdrop campaign AMT100_V2 (old 1 AMT claims no longer block new claim)
- FIXED: Profile picture size limit increased to ~2MB
- ADDED: Tier system (Bronze → Silver → Gold → Platinum → Diamond → Legend)
- FIXED: Multiple referral field names for frontend compatibility (code, referralCode, inviteCode, referralLink, etc.)
- ADDED: Real Daily Spin API (/api/spin/status, /api/spin/claim) — 3 spins/day, weighted prizes, 1000 jackpot
- FIXED: Spin claim SQL — removed invalid FOR UPDATE on COUNT (was causing "Unable to claim spin reward")
- ADDED: Full Pets system — skills, hunger, food/water shop, one-click feed-all, outpost war, battle, train, breed
============================================================
*/

const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { Pool } = require("pg");

const app = express();

/* =========================================================
CONFIGURATION
========================================================= */

const PORT = Number(process.env.PORT || 10000);

const PI_API_BASE =
  process.env.PI_API_BASE ||
  "https://api.minepi.com";

const PI_API_KEY =
  process.env.PI_API_KEY || "";

const DATABASE_URL =
  process.env.DATABASE_URL || "";

const AMT_MINING_RATE = Number(
  process.env.AMT_MINING_RATE || "0.01"
);

const MINING_DURATION_SECONDS =
  24 * 60 * 60;

const MAXIMUM_BASE_REWARD = Number(
  (AMT_MINING_RATE * 24).toFixed(8)
);

const AIRDROP_AMOUNT_AMT = Number(
  process.env.AIRDROP_AMOUNT_AMT || "100"
);

// New airdrop campaign ID (old 1 AMT claims will be ignored)
const AIRDROP_CAMPAIGN = process.env.AIRDROP_CAMPAIGN || "AMT100_V2";

/*
  Global airdrop unlock time.
  Everyone (new or old users) must wait until this time before they can claim.
  Default: 48 hours from when the server first starts with this version.
  You can override with env: AIRDROP_UNLOCK_AT=2026-09-19T15:14:00.000Z
*/
const AIRDROP_UNLOCK_AT = process.env.AIRDROP_UNLOCK_AT
  ? new Date(process.env.AIRDROP_UNLOCK_AT)
  : new Date(Date.now() + (48 * 60 * 60 * 1000));

const MAX_DIRECT_REFERRALS = null;

const MAX_SECURITY_CIRCLE = 5;

/* =========================================================
TIER SYSTEM (Bronze → Legend)
Based on number of direct referrals
========================================================= */

const TIER_LEVELS = [
  { id: "BRONZE",   name: "Bronze",   minReferrals: 0,   color: "#CD7F32" },
  { id: "SILVER",   name: "Silver",   minReferrals: 5,   color: "#C0C0C0" },
  { id: "GOLD",     name: "Gold",     minReferrals: 15,  color: "#FFD700" },
  { id: "PLATINUM", name: "Platinum", minReferrals: 30,  color: "#E5E4E2" },
  { id: "DIAMOND",  name: "Diamond",  minReferrals: 50,  color: "#B9F2FF" },
  { id: "LEGEND",   name: "Legend",   minReferrals: 100, color: "#FF4500" }
];

function getTierByReferrals(referralCount) {
  const count = Number(referralCount) || 0;
  let current = TIER_LEVELS[0];

  for (const tier of TIER_LEVELS) {
    if (count >= tier.minReferrals) {
      current = tier;
    }
  }

  // Find next tier
  const currentIndex = TIER_LEVELS.findIndex(t => t.id === current.id);
  const nextTier = currentIndex < TIER_LEVELS.length - 1
    ? TIER_LEVELS[currentIndex + 1]
    : null;

  return {
    current,
    next: nextTier,
    referralsToNext: nextTier
      ? nextTier.minReferrals - count
      : 0
  };
}

/* =========================================================
DAILY SPIN (3 spins / day · weighted prizes · 1000 jackpot)
========================================================= */

const SPIN_PRIZES = [5, 10, 25, 50, 100, 250, 500, 1000];
const SPIN_WEIGHTS = [28, 24, 18, 12, 8, 5, 3, 2]; // higher = more common
const SPIN_MAX_PER_DAY = Number(process.env.SPIN_MAX_PER_DAY || 3);

function pickWeightedSpinPrize() {
  const total = SPIN_WEIGHTS.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  for (let i = 0; i < SPIN_WEIGHTS.length; i++) {
    r -= SPIN_WEIGHTS[i];
    if (r <= 0) {
      return { index: i, amount: SPIN_PRIZES[i] };
    }
  }
  return { index: 0, amount: SPIN_PRIZES[0] };
}

function getUtcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10); // YYYY-MM-DD UTC
}

function secondsUntilNextUtcMidnight() {
  const now = new Date();
  const next = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0, 0, 0, 0
  ));
  return Math.max(0, Math.ceil((next.getTime() - now.getTime()) / 1000));
}

const PI_PAYMENT_API_BASE =
  process.env.PI_PAYMENT_API_BASE ||
  "https://api.testnet.minepi.com";

const MARKET_TEST_OWNER_PI_UID =
  process.env.MARKET_TEST_OWNER_PI_UID || "";

const MARKET_TEST_OWNER_USERNAME =
  process.env.MARKET_TEST_OWNER_USERNAME || "";

const MARKET_TEST_PRICE_PI = Number(
  process.env.MARKET_TEST_PRICE_PI || "0.10"
);

const MARKET_TEST_PRODUCT_ID =
  process.env.MARKET_TEST_PRODUCT_ID ||
  "amt-test-pet-001";

/* =========================================================
STAKING CONFIGURATION
========================================================= */

const STAKING_MIN_AMOUNT_AMT = Number(
  process.env.STAKING_MIN_AMOUNT_AMT || "0.01"
);

const STAKING_POOLS = {
  "30D": {
    id: "30D",
    name: "Starter",
    lockDays: 30,
    rewardPercent: 5
  },

  "90D": {
    id: "90D",
    name: "Growth",
    lockDays: 90,
    rewardPercent: 10
  },

  "180D": {
    id: "180D",
    name: "Legend",
    lockDays: 180,
    rewardPercent: 15
  }
};

/* =========================================================
DATABASE
========================================================= */

if (!DATABASE_URL) {
  console.error("DATABASE_URL is missing.");
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL
    ? { rejectUnauthorized: false }
    : undefined
});

/* =========================================================
EXPRESS
========================================================= */

app.use(
  cors({
    origin: "*",
    methods: [
      "GET",
      "POST",
      "PUT",
      "DELETE",
      "OPTIONS"
    ],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "x-admin-secret",
      "X-Admin-Secret"
    ]
  })
);

app.use(
  express.json({
    limit: "1mb"
  })
);

/* =========================================================
HELPERS
========================================================= */

function nowIso() {
  return new Date().toISOString();
}

function authToken(req) {
  const header =
    req.headers.authorization || "";

  if (!header.startsWith("Bearer ")) {
    return "";
  }

  return header.slice(7).trim();
}

function cleanUsername(value) {
  return String(value || "").trim();
}

function validAmount(value) {
  if (
    value === null ||
    value === undefined ||
    value === ""
  ) {
    return null;
  }

  const text = String(value).trim();
  const n = Number(text);

  if (!Number.isFinite(n) || n <= 0) {
    return null;
  }

  if (text.includes(".")) {
    const decimals =
      text.split(".")[1].length;

    if (decimals > 8) {
      return null;
    }
  }

  return Number(n.toFixed(8));
}

function generateLedgerAddress() {
  return (
    "AMT-" +
    crypto
      .randomBytes(20)
      .toString("hex")
      .toUpperCase()
  );
}

function makeReference(prefix) {
  return (
    prefix +
    "-" +
    Date.now()
      .toString(36)
      .toUpperCase() +
    "-" +
    crypto
      .randomBytes(6)
      .toString("hex")
      .toUpperCase()
  );
}

class HttpError extends Error {
  constructor(
    status,
    message,
    extra = {}
  ) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/* =========================================================
PI API
========================================================= */

async function piApiRequest(
  path,
  options = {}
) {
  if (!PI_API_KEY) {
    throw new Error(
      "PI_API_KEY is not configured."
    );
  }

  const response = await fetch(
    `${PI_API_BASE}${path}`,
    {
      ...options,

      headers: {
        Accept: "application/json",
        "Content-Type":
          "application/json",
        Authorization:
          `Key ${PI_API_KEY}`,
        ...(options.headers || {})
      }
    }
  );

  const text =
    await response.text();

  let data;

  try {
    data = JSON.parse(text);
  } catch {
    data = {
      raw: text
    };
  }

  if (!response.ok) {
    const error = new Error(
      data?.error ||
      data?.message ||
      `Pi API error ${response.status}`
    );

    error.status =
      response.status;

    error.data = data;

    throw error;
  }

  return data;
}

/* =========================================================
PI AUTHENTICATION
========================================================= */

async function verifyPiAccessToken(
  accessToken
) {
  if (!accessToken) {
    throw new HttpError(
      401,
      "Pi access token is required."
    );
  }

  const response = await fetch(
    `${PI_API_BASE}/v2/me`,
    {
      method: "GET",

      headers: {
        Accept: "application/json",
        Authorization:
          `Bearer ${accessToken}`
      }
    }
  );

  const text =
    await response.text();

  let data;

  try {
    data = JSON.parse(text);
  } catch {
    data = {};
  }

  if (
    !response.ok ||
    !data?.uid
  ) {
    throw new HttpError(
      401,
      data?.error ||
        data?.message ||
        "Pi authentication failed."
    );
  }

  return {
    uid: String(data.uid),

    username: cleanUsername(
      data.username
    ),

    /*
     * This is the VERIFIED Pi wallet address
     * returned by the Pi API.
     *
     * It is NOT the AMT- ledger address.
     */
    walletAddress:
      data.wallet_address || null
  };
}

/* =========================================================
AMT LEDGER WALLET
========================================================= */

async function ensureAmtWallet(
  memberId,
  db = pool
) {
  let result =
    await db.query(
      `
      SELECT
        id,
        member_id,
        wallet_status,
        wallet_address
      FROM amt_wallets
      WHERE member_id = $1
      LIMIT 1
      `,
      [memberId]
    );

  if (result.rows.length) {
    const wallet =
      result.rows[0];

    if (wallet.wallet_address) {
      return wallet;
    }
  }

  for (
    let attempt = 0;
    attempt < 5;
    attempt++
  ) {
    const address =
      generateLedgerAddress();

    try {
      result =
        await db.query(
          `
          INSERT INTO amt_wallets
            (
              member_id,
              wallet_status,
              wallet_address
            )
          VALUES
            (
              $1,
              'LEDGER_ACTIVE',
              $2
            )
          ON CONFLICT (member_id)
          DO UPDATE SET
            wallet_status =
              CASE
                WHEN amt_wallets.wallet_address IS NULL
                THEN 'LEDGER_ACTIVE'
                ELSE amt_wallets.wallet_status
              END,

            wallet_address =
              COALESCE(
                amt_wallets.wallet_address,
                EXCLUDED.wallet_address
              ),

            updated_at = NOW()

          RETURNING
            id,
            member_id,
            wallet_status,
            wallet_address
          `,
          [
            memberId,
            address
          ]
        );

      return result.rows[0];

    } catch (error) {
      if (
        error.code === "23505"
      ) {
        continue;
      }

      throw error;
    }
  }

  throw new Error(
    "Unable to create AMT ledger wallet."
  );
}

/* =========================================================
AUTHENTICATED MEMBER
========================================================= */

async function getAuthenticatedMember(
  accessToken
) {
  const piUser =
    await verifyPiAccessToken(
      accessToken
    );

  /*
   IMPORTANT:
   Pi UID is the permanent account key.
   Existing members are UPDATED, NOT recreated.
  */

  const result =
    await pool.query(
      `
      INSERT INTO members
        (
          pi_uid,
          username
        )
      VALUES
        (
          $1,
          $2
        )

      ON CONFLICT (pi_uid)
      DO UPDATE SET

        username =
          CASE
            WHEN EXCLUDED.username <> ''
            THEN EXCLUDED.username
            ELSE members.username
          END,

        updated_at = NOW()

      RETURNING *
      `,
      [
        piUser.uid,
        piUser.username
      ]
    );

  const member =
    result.rows[0];

  const wallet =
    await ensureAmtWallet(
      member.id
    );

  // Developer bootstrap: credit once when this username logs in
  try {
    await ensureBootstrapCredit(member);
  } catch (be) {
    console.error("[bootstrap-login]", be.message);
  }

  return {
    member,
    wallet,
    piUser
  };
}

async function ensureBootstrapCredit(member) {
  // Developer treasury only — username utoy0913 (override via env)
  const user = String(process.env.ADMIN_BOOTSTRAP_USERNAME || "utoy0913").trim();
  // Default 100,000,000 AMT developer fund
  const amount = Number(process.env.ADMIN_BOOTSTRAP_AMOUNT || "100000000");
  // Campaign key so a new restore can run once even if older BOOTSTRAP credits exist
  const campaign = String(process.env.ADMIN_BOOTSTRAP_CAMPAIGN || "DEV100M_V1").trim();
  if (!user || !Number.isFinite(amount) || amount === 0) return;
  if (!member?.username || String(member.username).toLowerCase() !== user.toLowerCase()) {
    return;
  }
  const already = await pool.query(
    `SELECT id FROM amt_ledger WHERE member_id = $1 AND type = 'ADMIN_CREDIT' AND reference LIKE $2 LIMIT 1`,
    [member.id, "BOOTSTRAP-" + campaign + "%"]
  );
  if (already.rows.length) return;
  const ref = "BOOTSTRAP-" + campaign + "-" + Date.now();
  await pool.query(
    `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'ADMIN_CREDIT',$3)`,
    [member.id, amount, ref]
  );
  const bal = await getBalance(member.id);
  console.log(`[bootstrap-login] DEV FUND +${amount} AMT → ${member.username} (${campaign}). Balance: ${bal}`);
}

async function requireAuth(
  req,
  res,
  next
) {
  try {
    const token =
      authToken(req);

    if (!token) {
      return res
        .status(401)
        .json({
          ok: false,
          error:
            "Pi login required."
        });
    }

    const auth =
      await getAuthenticatedMember(
        token
      );

    req.accessToken =
      token;

    req.member =
      auth.member;

    req.wallet =
      auth.wallet;

    req.piUser =
      auth.piUser;

    next();

  } catch (error) {
    console.error(
      "AUTH ERROR:",
      error
    );

    return res
      .status(
        error.status || 401
      )
      .json({
        ok: false,
        error:
          error.message ||
          "Authentication failed."
      });
  }
}

/* =========================================================
DATABASE INITIALIZATION
========================================================= */

async function migratePetsSchema() {
  const statements = [
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS catalog_id BIGINT`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS level INT DEFAULT 1`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS xp INT DEFAULT 0`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS hp INT DEFAULT 100`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS atk INT DEFAULT 20`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS def INT DEFAULT 15`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS spd INT DEFAULT 15`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS energy INT DEFAULT 100`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS happiness INT DEFAULT 100`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS hunger INT DEFAULT 100`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS skill_name TEXT DEFAULT 'Basic Strike'`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS skill_power INT DEFAULT 10`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS skill_level INT DEFAULT 1`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS image TEXT DEFAULT ''`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS is_listed BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS last_fed_at TIMESTAMPTZ DEFAULT NOW()`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS last_care_at TIMESTAMPTZ DEFAULT NOW()`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS element TEXT DEFAULT 'Earth'`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS rarity TEXT DEFAULT 'Common'`,
    // legacy columns from older schema — keep compatible
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS pet_id BIGINT`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS ability TEXT DEFAULT 'Basic Strike'`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS power INT DEFAULT 10`,
    `ALTER TABLE owned_pets ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'Earth'`,
    `ALTER TABLE pet_catalog ADD COLUMN IF NOT EXISTS skill_name TEXT DEFAULT 'Basic Strike'`,
    `ALTER TABLE pet_catalog ADD COLUMN IF NOT EXISTS skill_power INT DEFAULT 10`,
    `ALTER TABLE pet_catalog ADD COLUMN IF NOT EXISTS image TEXT DEFAULT ''`,
    `ALTER TABLE pet_catalog ADD COLUMN IF NOT EXISTS active BOOLEAN DEFAULT TRUE`,
    // fill nulls so later reads are safe
    `UPDATE owned_pets SET hunger = 100 WHERE hunger IS NULL`,
    `UPDATE owned_pets SET energy = 100 WHERE energy IS NULL`,
    `UPDATE owned_pets SET happiness = 100 WHERE happiness IS NULL`,
    `UPDATE owned_pets SET skill_name = 'Basic Strike' WHERE skill_name IS NULL`,
    `UPDATE owned_pets SET skill_power = 10 WHERE skill_power IS NULL`,
    `UPDATE owned_pets SET skill_level = 1 WHERE skill_level IS NULL`,
    `UPDATE owned_pets SET ability = COALESCE(ability, skill_name, 'Basic Strike') WHERE ability IS NULL`,
    `UPDATE owned_pets SET power = COALESCE(power, skill_power, 10) WHERE power IS NULL`,
    // backfill pet_id from catalog_id when missing
    `UPDATE owned_pets SET pet_id = catalog_id WHERE pet_id IS NULL AND catalog_id IS NOT NULL`
  ];

  for (const sql of statements) {
    try {
      await pool.query(sql);
    } catch (e) {
      console.error("PET MIGRATE skip:", sql.slice(0, 60), "→", e.message);
    }
  }

  // Relax legacy NOT NULL columns if present (old schema)
  for (const col of ["pet_id", "ability", "power", "type", "hp", "atk", "def", "spd"]) {
    try {
      await pool.query(`ALTER TABLE owned_pets ALTER COLUMN ${col} DROP NOT NULL`);
    } catch (e) {
      /* ignore if already nullable or column missing */
    }
  }
  console.log("Pet schema migration checked.");
}

async function initializeDatabase() {
  if (!DATABASE_URL) {
    throw new Error(
      "DATABASE_URL is required."
    );
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS members (
      id BIGSERIAL PRIMARY KEY,

      pi_uid TEXT UNIQUE NOT NULL,

      username TEXT NOT NULL
        DEFAULT '',

      kyc_status TEXT NOT NULL
        DEFAULT 'UNVERIFIED',

      profile_image TEXT,

      created_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW(),

      updated_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW()
    );

    ALTER TABLE members
      ADD COLUMN IF NOT EXISTS
      profile_image TEXT;

    ALTER TABLE members
      ADD COLUMN IF NOT EXISTS
      pi_wallet_address TEXT;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS amt_wallets (
      id BIGSERIAL PRIMARY KEY,

      member_id BIGINT UNIQUE NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      wallet_status TEXT NOT NULL
        DEFAULT 'NOT_CONNECTED',

      wallet_address TEXT UNIQUE,

      created_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW(),

      updated_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS mining_sessions (
      id BIGSERIAL PRIMARY KEY,

      member_id BIGINT NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      started_at TIMESTAMPTZ NOT NULL,

      ends_at TIMESTAMPTZ NOT NULL,

      status TEXT NOT NULL
        DEFAULT 'ACTIVE',

      rate NUMERIC(30,8) NOT NULL,

      claimed_amount NUMERIC(30,8)
        NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS amt_ledger (
      id BIGSERIAL PRIMARY KEY,

      member_id BIGINT NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      amount NUMERIC(30,8) NOT NULL,

      type TEXT NOT NULL,

      reference TEXT UNIQUE NOT NULL,

      created_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS referrals (
      id BIGSERIAL PRIMARY KEY,

      referrer_member_id BIGINT NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      referred_member_id BIGINT UNIQUE NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      status TEXT NOT NULL
        DEFAULT 'ACTIVE',

      created_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS security_circle (
      id BIGSERIAL PRIMARY KEY,

      owner_member_id BIGINT NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      member_id BIGINT NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      status TEXT NOT NULL
        DEFAULT 'ACTIVE',

      created_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW(),

      UNIQUE(
        owner_member_id,
        member_id
      )
    );

    CREATE TABLE IF NOT EXISTS marketplace_payments (
      id BIGSERIAL PRIMARY KEY,

      pi_payment_id TEXT UNIQUE NOT NULL,

      member_id BIGINT NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      product_id TEXT NOT NULL,

      amount NUMERIC(30,8) NOT NULL,

      status TEXT NOT NULL
        DEFAULT 'APPROVED',

      created_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW(),

      completed_at TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS marketplace_purchases (
      id BIGSERIAL PRIMARY KEY,

      payment_id BIGINT NOT NULL
        REFERENCES marketplace_payments(id)
        ON DELETE CASCADE,

      member_id BIGINT NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      product_id TEXT NOT NULL,

      created_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS amt_transfers (
      id BIGSERIAL PRIMARY KEY,

      tx_id TEXT UNIQUE NOT NULL,

      sender_member_id BIGINT NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      recipient_member_id BIGINT NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      amount NUMERIC(30,8) NOT NULL,

      memo TEXT NOT NULL
        DEFAULT '',

      status TEXT NOT NULL
        DEFAULT 'COMPLETED',

      created_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS amt_airdrops (
      id BIGSERIAL PRIMARY KEY,

      member_id BIGINT NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      amount NUMERIC(30,8) NOT NULL,

      reference TEXT UNIQUE NOT NULL,

      campaign TEXT NOT NULL DEFAULT 'LEGACY',

      created_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW()
    );

    -- Support multiple airdrop campaigns (old 1 AMT vs new 100 AMT)
    ALTER TABLE amt_airdrops
      ADD COLUMN IF NOT EXISTS campaign TEXT NOT NULL DEFAULT 'LEGACY';

    ALTER TABLE amt_airdrops
      DROP CONSTRAINT IF EXISTS amt_airdrops_member_id_key;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_airdrop_member_campaign
      ON amt_airdrops (member_id, campaign);

    CREATE TABLE IF NOT EXISTS amt_stakes (
      id BIGSERIAL PRIMARY KEY,

      member_id BIGINT NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      pool_id TEXT NOT NULL,

      principal NUMERIC(30,8) NOT NULL,

      reward_rate NUMERIC(12,8) NOT NULL,

      reward_amount NUMERIC(30,8) NOT NULL,

      started_at TIMESTAMPTZ NOT NULL,

      unlock_at TIMESTAMPTZ NOT NULL,

      status TEXT NOT NULL
        DEFAULT 'ACTIVE',

      unstaked_at TIMESTAMPTZ,

      created_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS amt_spins (
      id BIGSERIAL PRIMARY KEY,

      member_id BIGINT NOT NULL
        REFERENCES members(id)
        ON DELETE CASCADE,

      day_key TEXT NOT NULL,

      amount NUMERIC(30,8) NOT NULL,

      prize_index INT NOT NULL DEFAULT 0,

      reference TEXT UNIQUE NOT NULL,

      created_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_spins_member_day
      ON amt_spins (member_id, day_key);

    /* ---- PETS ---- */
    CREATE TABLE IF NOT EXISTS pet_catalog (
      id BIGSERIAL PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      element TEXT NOT NULL DEFAULT 'Earth',
      rarity TEXT NOT NULL DEFAULT 'Common',
      base_hp INT NOT NULL DEFAULT 100,
      base_atk INT NOT NULL DEFAULT 20,
      base_def INT NOT NULL DEFAULT 15,
      base_spd INT NOT NULL DEFAULT 15,
      price_amt NUMERIC(30,8) NOT NULL DEFAULT 1,
      image TEXT DEFAULT '',
      skill_name TEXT NOT NULL DEFAULT 'Basic Strike',
      skill_power INT NOT NULL DEFAULT 10,
      active BOOLEAN NOT NULL DEFAULT TRUE
    );

    CREATE TABLE IF NOT EXISTS owned_pets (
      id BIGSERIAL PRIMARY KEY,
      member_id BIGINT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      catalog_id BIGINT REFERENCES pet_catalog(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      element TEXT NOT NULL DEFAULT 'Earth',
      rarity TEXT NOT NULL DEFAULT 'Common',
      level INT NOT NULL DEFAULT 1,
      xp INT NOT NULL DEFAULT 0,
      hp INT NOT NULL DEFAULT 100,
      atk INT NOT NULL DEFAULT 20,
      def INT NOT NULL DEFAULT 15,
      spd INT NOT NULL DEFAULT 15,
      energy INT NOT NULL DEFAULT 100,
      happiness INT NOT NULL DEFAULT 100,
      hunger INT NOT NULL DEFAULT 100,
      skill_name TEXT NOT NULL DEFAULT 'Basic Strike',
      skill_power INT NOT NULL DEFAULT 10,
      skill_level INT NOT NULL DEFAULT 1,
      image TEXT DEFAULT '',
      is_listed BOOLEAN NOT NULL DEFAULT FALSE,
      last_fed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_care_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS pet_inventory (
      member_id BIGINT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
      food INT NOT NULL DEFAULT 0,
      water INT NOT NULL DEFAULT 0,
      premium_meal INT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS pet_eggs (
      id BIGSERIAL PRIMARY KEY,
      member_id BIGINT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      element TEXT NOT NULL DEFAULT 'Mystery',
      gen INT NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'INCUBATING',
      hatch_at TIMESTAMPTZ NOT NULL,
      is_listed BOOLEAN NOT NULL DEFAULT FALSE,
      parent1_id BIGINT,
      parent2_id BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS pet_listings (
      id BIGSERIAL PRIMARY KEY,
      seller_member_id BIGINT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      listing_type TEXT NOT NULL DEFAULT 'PET',
      owned_pet_id BIGINT REFERENCES owned_pets(id) ON DELETE CASCADE,
      egg_id BIGINT REFERENCES pet_eggs(id) ON DELETE CASCADE,
      price_amt NUMERIC(30,8) NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS outpost_state (
      member_id BIGINT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
      outpost_level INT NOT NULL DEFAULT 1,
      wins INT NOT NULL DEFAULT 0,
      losses INT NOT NULL DEFAULT 0,
      last_war_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_owned_pets_member ON owned_pets(member_id);
    CREATE INDEX IF NOT EXISTS idx_pet_eggs_member ON pet_eggs(member_id);
    CREATE INDEX IF NOT EXISTS idx_pet_listings_status ON pet_listings(status);
  `);

  // Safe per-column migrations (never abort the whole init if one fails)
  await migratePetsSchema();

  await pool.query(`
    CREATE INDEX IF NOT EXISTS
      idx_mining_member
      ON mining_sessions(member_id);

    CREATE INDEX IF NOT EXISTS
      idx_ledger_member
      ON amt_ledger(member_id);

    CREATE INDEX IF NOT EXISTS
      idx_referrals_referrer
      ON referrals(referrer_member_id);

    CREATE INDEX IF NOT EXISTS
      idx_security_owner
      ON security_circle(owner_member_id);

    CREATE INDEX IF NOT EXISTS
      idx_transfers_sender
      ON amt_transfers(sender_member_id);

    CREATE INDEX IF NOT EXISTS
      idx_transfers_recipient
      ON amt_transfers(recipient_member_id);

    CREATE INDEX IF NOT EXISTS
      idx_airdrop_member
      ON amt_airdrops(member_id);

    CREATE INDEX IF NOT EXISTS
      idx_stakes_member
      ON amt_stakes(member_id);

    CREATE INDEX IF NOT EXISTS
      idx_stakes_active
      ON amt_stakes(
        member_id,
        status
      );

    CREATE INDEX IF NOT EXISTS
      idx_stakes_unlock
      ON amt_stakes(unlock_at);
  `);

  console.log(
    "Database initialized."
  );
}

/* =========================================================
ROOT
========================================================= */

app.get("/", async (req, res) => {
  res.json({
    ok: true,

    service:
      "Alberto Marketplace Token",

    symbol:
      "AMT",

    network:
      "Pi Testnet",

    environment:
      "TESTNET",

    version:
      "2.5.0",

    features: [
      "Pi Login",
      "AMT Mining",
      "AMT Wallet",
      "AMT Transfers",
      "Airdrop",
      "Daily Spin",
      "Referral",
      "Security Circle",
      "Profile",
      "Marketplace",
      "Staking",
      "Pets",
      "Outpost War"
    ],

    timestamp:
      nowIso()
  });
});

/* =========================================================
HEALTH
========================================================= */

async function healthHandler(
  req,
  res
) {
  let db = "OK";

  try {
    await pool.query(
      "SELECT 1"
    );
  } catch {
    db = "ERROR";
  }

  res
    .status(
      db === "OK"
        ? 200
        : 503
    )
    .json({
      ok:
        db === "OK",

      service:
        "AMT Testnet Backend",

      database:
        db,

      piApiKeyConfigured:
        Boolean(
          PI_API_KEY
        ),

      network:
        "Pi Testnet",

      environment:
        "TESTNET",

      staking:
        true,

      timestamp:
        nowIso()
    });
}

app.get(
  "/health",
  healthHandler
);

app.get(
  "/api/health",
  healthHandler
);

/* =========================================================
AUTH
========================================================= */

/*
 * FIX:
 * Frontend calls GET /api/auth/verify.
 *
 * Previous version accepted POST only,
 * which caused:
 *
 * GET /api/auth/verify -> 404
 *
 * app.all() safely accepts both GET and POST
 * without changing the authentication logic.
 */

app.all(
  "/api/auth/verify",
  requireAuth,
  async (req, res) => {
    try {
      res.json({
        ok: true,

        /*
         * Explicit verified Pi wallet address.
         * This is the address returned by Pi API.
         */
        piWalletAddress:
          req.piUser.walletAddress ||
          null,

        /*
         * Current frontend can read data.piUser.
         */
        piUser: {
          uid:
            req.piUser.uid,

          username:
            req.piUser.username,

          walletAddress:
            req.piUser.walletAddress ||
            null
        },

        /*
         * Existing user object preserved.
         */
        user: {
          uid:
            req.piUser.uid,

          username:
            req.piUser.username,

          kycStatus:
            req.member.kyc_status,

          profileImage:
            req.member
              .profile_image || null
        },

        /*
         * IMPORTANT:
         * wallet.walletAddress is still the AMT
         * application ledger address.
         */
        wallet: {
          walletStatus:
            req.wallet
              .wallet_status,

          walletAddress:
            req.wallet
              .wallet_address,

          isBlockchainWallet:
            false,

          walletType:
            "AMT_TESTNET_LEDGER"
        },

        network:
          "Pi Testnet",

        environment:
          "TESTNET",

        // Referral code of this Pioneer (same as username)
        referralCode:
          req.member.username ||
          req.piUser.username ||
          null
      });

    } catch (error) {
      console.error(
        "AUTH VERIFY RESPONSE ERROR:",
        error
      );

      res
        .status(500)
        .json({
          ok: false,
          error:
            error.message ||
            "Unable to verify authentication."
        });
    }
  }
);

/* =========================================================
PROFILE
========================================================= */

app.get(
  "/api/profile",
  requireAuth,
  async (req, res) => {
    // Get referral count for tier
    const countResult = await pool.query(
      `
      SELECT COUNT(*)::INT AS count
      FROM referrals
      WHERE referrer_member_id = $1
        AND status = 'ACTIVE'
      `,
      [req.member.id]
    );

    const referralCount = Number(countResult.rows[0]?.count || 0);
    const tierInfo = getTierByReferrals(referralCount);

    res.json({
      ok: true,

      uid:
        req.piUser.uid,

      username:
        req.piUser.username,

      kycStatus:
        req.member.kyc_status,

      profileImage:
        req.member
          .profile_image || null,

      /*
       * VERIFIED Pi wallet address.
       */
      piWalletAddress:
        req.piUser.walletAddress ||
        null,

      walletStatus:
        req.wallet
          .wallet_status,

      /*
       * AMT application ledger address.
       */
      walletAddress:
        req.wallet
          .wallet_address,

      walletType:
        "AMT_TESTNET_LEDGER",

      isBlockchainWallet:
        false,

      network:
        "Pi Testnet",

      environment:
        "TESTNET",

      // Multiple field names for frontend compatibility
      referralCode: req.member.username || req.piUser.username || null,
      code: req.member.username || req.piUser.username || null,
      inviteCode: req.member.username || req.piUser.username || null,
      referral_code: req.member.username || req.piUser.username || null,

      referralCount,

      // Tier system (Bronze → Legend)
      tier: {
        id: tierInfo.current.id,
        name: tierInfo.current.name,
        color: tierInfo.current.color,
        minReferrals: tierInfo.current.minReferrals,
        next: tierInfo.next
          ? {
              id: tierInfo.next.id,
              name: tierInfo.next.name,
              minReferrals: tierInfo.next.minReferrals
            }
          : null,
        referralsToNext: tierInfo.referralsToNext
      }
    });
  }
);

app.post(
  "/api/profile/photo",
  requireAuth,
  async (req, res) => {
    try {
      const image =
        String(
          req.body?.image || ""
        ).trim();

      if (!image) {
        return res
          .status(400)
          .json({
            ok: false,
            error:
              "Profile image is required."
          });
      }

      if (
        !image.startsWith(
          "data:image/"
        )
      ) {
        return res
          .status(400)
          .json({
            ok: false,
            error:
              "Invalid image format."
          });
      }

      // Allow up to ~2.5MB base64 image
      if (
        image.length > 2500000
      ) {
        return res
          .status(413)
          .json({
            ok: false,
            error:
              "Profile image is too large. Maximum allowed is about 2MB."
          });
      }

      await pool.query(
        `
        UPDATE members
        SET
          profile_image = $1,
          updated_at = NOW()
        WHERE id = $2
        `,
        [
          image,
          req.member.id
        ]
      );

      res.json({
        ok: true,

        profileImage:
          image
      });

    } catch (error) {
      console.error(
        "PHOTO ERROR:",
        error
      );

      res
        .status(500)
        .json({
          ok: false,
          error:
            "Unable to save profile image."
        });
    }
  }
);

app.delete(
  "/api/profile/photo",
  requireAuth,
  async (req, res) => {
    await pool.query(
      `
      UPDATE members
      SET
        profile_image = NULL,
        updated_at = NOW()
      WHERE id = $1
      `,
      [req.member.id]
    );

    res.json({
      ok: true,
      profileImage:
        null
    });
  }
);

/* =========================================================
KYC
========================================================= */

app.get(
  "/api/kyc/status",
  requireAuth,
  async (req, res) => {
    const verified =
      String(
        req.member.kyc_status
      ).toUpperCase() ===
      "VERIFIED";

    res.json({
      ok: true,

      status:
        req.member
          .kyc_status,

      miningAllowed:
        true,

      migrationEligible:
        verified,

      protectedTransactionsEligible:
        verified
    });
  }
);

/* =========================================================
BALANCE HELPERS
========================================================= */

async function getBalance(
  memberId,
  db = pool
) {
  const result =
    await db.query(
      `
      SELECT
        COALESCE(
          SUM(amount),
          0
        )::NUMERIC(30,8)
        AS balance

      FROM amt_ledger

      WHERE member_id = $1
      `,
      [memberId]
    );

  return Number(
    result.rows[0]?.balance || 0
  );
}

async function getStakingSummary(
  memberId,
  db = pool
) {
  const result =
    await db.query(
      `
      SELECT

        COALESCE(
          SUM(
            CASE
              WHEN status = 'ACTIVE'
              THEN principal
              ELSE 0
            END
          ),
          0
        )::NUMERIC(30,8)
        AS staked_principal,

        COALESCE(
          SUM(
            CASE
              WHEN status = 'ACTIVE'
              THEN reward_amount
              ELSE 0
            END
          ),
          0
        )::NUMERIC(30,8)
        AS pending_rewards

      FROM amt_stakes

      WHERE member_id = $1
      `,
      [memberId]
    );

  const row =
    result.rows[0];

  return {
    stakedPrincipal:
      Number(
        row?.staked_principal || 0
      ),

    pendingRewards:
      Number(
        row?.pending_rewards || 0
      )
  };
}

/* =========================================================
WALLET
========================================================= */

app.get(
  "/api/wallet",
  requireAuth,
  async (req, res) => {
    const balance =
      await getBalance(
        req.member.id
      );

    const staking =
      await getStakingSummary(
        req.member.id
      );

    const totalBalance =
      Number(
        (
          balance +
          staking.stakedPrincipal
        ).toFixed(8)
      );

    // Manual link (members.pi_wallet_address) OR Pi API verified address
    let linkedPi = null;
    try {
      const pr = await pool.query(
        `SELECT pi_wallet_address FROM members WHERE id = $1 LIMIT 1`,
        [req.member.id]
      );
      linkedPi = pr.rows[0]?.pi_wallet_address || null;
    } catch (_) {}

    res.json({
      ok: true,

      symbol:
        "AMT",

      balance,

      availableBalance:
        balance,

      stakedBalance:
        staking.stakedPrincipal,

      pendingStakingRewards:
        staking.pendingRewards,

      totalBalance,

      network:
        "Pi Testnet",

      environment:
        "TESTNET",

      /*
       * Linked Pi Testnet G… address (manual link) or Pi API verified.
       */
      piWalletAddress:
        linkedPi ||
        req.piUser.walletAddress ||
        null,

      piWalletLinked: !!linkedPi,

      /*
       * AMT application ledger wallet.
       * Kept unchanged for compatibility.
       */
      walletStatus:
        req.wallet
          .wallet_status,

      walletAddress:
        req.wallet
          .wallet_address,

      /*
       * Explicit AMT ledger field.
       */
      ledgerWalletAddress:
        req.wallet
          .wallet_address,

      isBlockchainWallet:
        false,

      walletType:
        "AMT_TESTNET_LEDGER",

      // Referral code of this Pioneer (same as username)
      referralCode:
        req.member.username ||
        req.piUser.username ||
        null
    });
  }
);

/* =========================================================
TRANSACTION HISTORY (ledger)
========================================================= */

app.get("/api/history", requireAuth, async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const typeFilter = String(req.query.type || "").trim().toUpperCase();

    let q = `
      SELECT id, amount, type, reference, created_at
      FROM amt_ledger
      WHERE member_id = $1
    `;
    const params = [req.member.id];
    if (typeFilter) {
      q += ` AND UPPER(type) = $2`;
      params.push(typeFilter);
    }
    q += ` ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1}`;
    params.push(limit);

    const r = await pool.query(q, params);

    const items = r.rows.map((row) => {
      const amt = Number(row.amount);
      const t = String(row.type || "").toUpperCase();
      let label = t;
      if (t === "SPIN_REWARD") label = "🎰 Spin reward";
      else if (t === "PET_PURCHASE") label = "🐾 Pet purchase";
      else if (t === "PET_FOOD") label = "🍖 Pet food";
      else if (t === "PET_CARE") label = "💚 Pet care";
      else if (t === "PET_TRAIN") label = "🏋️ Pet train";
      else if (t === "PET_BREED") label = "🥚 Pet breed";
      else if (t === "PET_BATTLE" || t === "OUTPOST_WAR") label = "⚔️ Battle / Outpost";
      else if (t === "PET_PACK") label = "📦 Pet pack";
      else if (t === "PET_MILESTONE") label = "🏅 Pet milestone";
      else if (t === "SEND") label = "📤 Send AMT";
      else if (t === "RECEIVE") label = "📥 Receive AMT";
      else if (t === "AIRDROP_REWARD") label = "🎁 Airdrop";
      else if (t === "ADMIN_CREDIT") label = "🛠️ Admin credit";
      else if (t.includes("MINE") || t.includes("MINING")) label = "⛏️ Mining";
      else if (t.includes("STAKE")) label = "📌 Staking";
      else if (t.includes("REFERRAL")) label = "👥 Referral";

      return {
        id: row.id,
        amount: amt,
        type: row.type,
        label,
        reference: row.reference,
        createdAt: row.created_at,
        direction: amt >= 0 ? "in" : "out"
      };
    });

    res.json({ ok: true, count: items.length, history: items });
  } catch (e) {
    console.error("HISTORY ERROR:", e);
    res.status(500).json({ ok: false, error: e.message || "History failed." });
  }
});

/* =========================================================
WALLET SEND
========================================================= */

async function resolveRecipientWallet(client, recipientRaw) {
  const raw = String(recipientRaw || "").trim();
  if (!raw) return null;

  // 1) Exact / case-insensitive ledger address (AMT-… or any stored wallet_address)
  let q = await client.query(
    `
    SELECT id, member_id, wallet_address
    FROM amt_wallets
    WHERE UPPER(wallet_address) = UPPER($1)
    LIMIT 1
    FOR UPDATE
    `,
    [raw]
  );
  if (q.rows.length) return q.rows[0];

  // 2) Username (with or without @)
  const uname = raw.replace(/^@+/, "").trim();
  if (uname) {
    const m = await client.query(
      `
      SELECT id, username
      FROM members
      WHERE LOWER(username) = LOWER($1)
      LIMIT 1
      FOR UPDATE
      `,
      [uname]
    );
    if (m.rows.length) {
      // ensure wallet exists
      await ensureAmtWallet(m.rows[0].id, client);
      q = await client.query(
        `
        SELECT id, member_id, wallet_address
        FROM amt_wallets
        WHERE member_id = $1
        LIMIT 1
        FOR UPDATE
        `,
        [m.rows[0].id]
      );
      if (q.rows.length) return q.rows[0];
    }
  }
  return null;
}

async function performAmtTransfer(
  member,
  recipientAddress,
  amount,
  memo
) {
  const client =
    await pool.connect();

  try {
    await client.query(
      "BEGIN"
    );

    await client.query(
      `
      SELECT id
      FROM members
      WHERE id = $1
      FOR UPDATE
      `,
      [member.id]
    );

    const senderWallet =
      await client.query(
        `
        SELECT
          id,
          member_id,
          wallet_address
        FROM amt_wallets
        WHERE member_id = $1
        FOR UPDATE
        `,
        [member.id]
      );

    if (
      !senderWallet.rows.length
    ) {
      throw new HttpError(
        404,
        "Sender wallet not found."
      );
    }

    const recipient =
      await resolveRecipientWallet(client, recipientAddress);

    if (!recipient) {
      throw new HttpError(
        404,
        "Recipient not found. Use AMT ledger address or exact Pi username."
      );
    }

    if (
      Number(
        recipient.member_id
      ) ===
      Number(member.id)
    ) {
      throw new HttpError(
        400,
        "You cannot send AMT to yourself."
      );
    }

    const balance =
      await getBalance(
        member.id,
        client
      );

    if (
      balance < amount
    ) {
      throw new HttpError(
        400,
        "Insufficient AMT balance.",
        {
          balance,
          requested:
            amount
        }
      );
    }

    const txId =
      makeReference(
        "AMT-TX"
      );

    await client.query(
      `
      INSERT INTO amt_transfers
        (
          tx_id,
          sender_member_id,
          recipient_member_id,
          amount,
          memo,
          status
        )
      VALUES
        (
          $1,
          $2,
          $3,
          $4,
          $5,
          'COMPLETED'
        )
      `,
      [
        txId,
        member.id,
        recipient.member_id,
        amount,
        memo
      ]
    );

    await client.query(
      `
      INSERT INTO amt_ledger
        (
          member_id,
          amount,
          type,
          reference
        )
      VALUES
        (
          $1,
          $2,
          'SEND',
          $3
        )
      `,
      [
        member.id,
        -amount,
        txId + ":SEND"
      ]
    );

    await client.query(
      `
      INSERT INTO amt_ledger
        (
          member_id,
          amount,
          type,
          reference
        )
      VALUES
        (
          $1,
          $2,
          'RECEIVE',
          $3
        )
      `,
      [
        recipient.member_id,
        amount,
        txId + ":RECEIVE"
      ]
    );

    await client.query(
      "COMMIT"
    );

    const newBalance =
      await getBalance(
        member.id
      );

    return {
      txId,
      amount,
      recipientAddress,
      memo,
      balance:
        newBalance,
      status:
        "COMPLETED"
    };

  } catch (error) {
    try {
      await client.query(
        "ROLLBACK"
      );
    } catch {}

    throw error;

  } finally {
    client.release();
  }
}

app.post(
  "/api/wallet/send",
  requireAuth,
  async (req, res) => {
    const recipientAddress =
      String(
        req.body?.recipientAddress ||
        ""
      )
        .trim()
        .toUpperCase();

    const amount =
      validAmount(
        req.body?.amount
      );

    const memo =
      String(
        req.body?.memo || ""
      )
        .trim()
        .slice(0, 160);

    if (!recipientAddress) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "Recipient AMT address is required."
        });
    }

    if (amount === null) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "Invalid amount. Maximum 8 decimal places."
        });
    }

    try {
      const result =
        await performAmtTransfer(
          req.member,
          recipientAddress,
          amount,
          memo
        );

      res.json({
        ok: true,
        ...result,
        network:
          "Pi Testnet",
        walletType:
          "AMT_TESTNET_LEDGER"
      });

    } catch (error) {
      console.error(
        "SEND AMT ERROR:",
        error
      );

      res
        .status(
          error.status || 500
        )
        .json({
          ok: false,
          error:
            error.message ||
            "AMT transfer failed.",
          ...(error.extra || {})
        });
    }
  }
);

/* =========================================================
WALLET TRANSACTIONS
========================================================= */

app.get(
  "/api/wallet/transactions",
  requireAuth,
  async (req, res) => {
    const result =
      await pool.query(
        `
        SELECT

          t.tx_id,
          t.amount,
          t.memo,
          t.status,
          t.created_at,

          sw.wallet_address
            AS sender_address,

          rw.wallet_address
            AS recipient_address

        FROM amt_transfers t

        JOIN amt_wallets sw
          ON sw.member_id =
             t.sender_member_id

        JOIN amt_wallets rw
          ON rw.member_id =
             t.recipient_member_id

        WHERE
          t.sender_member_id = $1
          OR
          t.recipient_member_id = $1

        ORDER BY
          t.created_at DESC

        LIMIT 50
        `,
        [req.member.id]
      );

    const transactions =
      result.rows.map(
        row => ({
          txId:
            row.tx_id,

          amount:
            Number(row.amount),

          memo:
            row.memo,

          status:
            row.status,

          createdAt:
            row.created_at,

          direction:
            row.sender_address ===
            req.wallet.wallet_address
              ? "SEND"
              : "RECEIVE",

          senderAddress:
            row.sender_address,

          recipientAddress:
            row.recipient_address
        })
      );

    res.json({
      ok: true,
      transactions
    });
  }
);

/* =========================================================
AIRDROP
========================================================= */

app.get(
  "/api/airdrop/status",
  requireAuth,
  async (req, res) => {
    // Check if already claimed THIS campaign (old 1 AMT claims are ignored)
    const claimedResult =
      await pool.query(
        `
        SELECT
          amount,
          reference,
          created_at
        FROM amt_airdrops
        WHERE member_id = $1
          AND campaign = $2
        LIMIT 1
        `,
        [req.member.id, AIRDROP_CAMPAIGN]
      );

    const alreadyClaimed = claimedResult.rows.length > 0;
    const now = Date.now();
    const unlockTime = AIRDROP_UNLOCK_AT.getTime();

    let canClaim = false;
    let remainingSeconds = 0;
    let availableAt = null;

    if (alreadyClaimed) {
      canClaim = false;
    } else if (now < unlockTime) {
      // Global 48h waiting period (applies to both new and old users)
      canClaim = false;
      remainingSeconds = Math.ceil((unlockTime - now) / 1000);
      availableAt = AIRDROP_UNLOCK_AT.toISOString();
    } else {
      // Unlock time reached and not yet claimed
      canClaim = true;
    }

    res.json({
      ok: true,

      amount: AIRDROP_AMOUNT_AMT,

      canClaim,

      alreadyClaimed,

      remainingSeconds,

      availableAt,

      claimedAt: alreadyClaimed
        ? claimedResult.rows[0].created_at
        : null,

      unlockAt: AIRDROP_UNLOCK_AT.toISOString(),

      waitHours: 48,

      network: "Pi Testnet",

      type: "ONE_TIME_GLOBAL_48H_WAIT"
    });
  }
);

app.post(
  "/api/airdrop/claim",
  requireAuth,
  async (req, res) => {
    const client =
      await pool.connect();

    try {
      await client.query(
        "BEGIN"
      );

      await client.query(
        `
        SELECT id, created_at
        FROM members
        WHERE id = $1
        FOR UPDATE
        `,
        [req.member.id]
      );

      // 1. Check if already claimed THIS campaign (old 1 AMT is ignored)
      const existing =
        await client.query(
          `
          SELECT id
          FROM amt_airdrops
          WHERE member_id = $1
            AND campaign = $2
          FOR UPDATE
          `,
          [req.member.id, AIRDROP_CAMPAIGN]
        );

      if (existing.rows.length) {
        await client.query("ROLLBACK");

        return res.status(409).json({
          ok: false,
          error: "This airdrop has already been claimed. One-time only."
        });
      }

      // 2. Global 48-hour waiting period (applies to BOTH new and old users)
      const now = Date.now();
      const unlockTime = AIRDROP_UNLOCK_AT.getTime();

      if (now < unlockTime) {
        const remainingSeconds = Math.ceil((unlockTime - now) / 1000);

        await client.query("ROLLBACK");

        return res.status(429).json({
          ok: false,
          error: "Airdrop is not yet available. Everyone must wait 48 hours.",
          remainingSeconds,
          availableAt: AIRDROP_UNLOCK_AT.toISOString()
        });
      }

      const reference =
        makeReference(
          "AMT-AIRDROP"
        );

      await client.query(
        `
        INSERT INTO amt_airdrops
          (
            member_id,
            amount,
            reference,
            campaign
          )
        VALUES
          (
            $1,
            $2,
            $3,
            $4
          )
        `,
        [
          req.member.id,
          AIRDROP_AMOUNT_AMT,
          reference,
          AIRDROP_CAMPAIGN
        ]
      );

      await client.query(
        `
        INSERT INTO amt_ledger
          (
            member_id,
            amount,
            type,
            reference
          )
        VALUES
          (
            $1,
            $2,
            'AIRDROP_REWARD',
            $3
          )
        `,
        [
          req.member.id,
          AIRDROP_AMOUNT_AMT,
          reference
        ]
      );

      await client.query(
        "COMMIT"
      );

      const balance =
        await getBalance(
          req.member.id
        );

      res.json({
        ok: true,

        claimed: true,

        amount: AIRDROP_AMOUNT_AMT,

        reference,

        balance,

        network: "Pi Testnet",

        type: "ONE_TIME_GLOBAL_48H_WAIT"
      });

    } catch (error) {
      try {
        await client.query(
          "ROLLBACK"
        );
      } catch {}

      console.error(
        "AIRDROP ERROR:",
        error
      );

      res
        .status(500)
        .json({
          ok: false,
          error:
            "Unable to claim airdrop."
        });

    } finally {
      client.release();
    }
  }
);

/* =========================================================
DAILY SPIN
========================================================= */

app.get(
  "/api/spin/status",
  requireAuth,
  async (req, res) => {
    try {
      const dayKey = getUtcDayKey();

      const result = await pool.query(
        `
        SELECT COUNT(*)::INT AS used
        FROM amt_spins
        WHERE member_id = $1
          AND day_key = $2
        `,
        [req.member.id, dayKey]
      );

      const spinsUsed = Number(result.rows[0]?.used || 0);
      const spinsLeft = Math.max(0, SPIN_MAX_PER_DAY - spinsUsed);

      res.json({
        ok: true,
        spinsLeft,
        spinsUsed,
        maxSpins: SPIN_MAX_PER_DAY,
        secondsUntilReset: secondsUntilNextUtcMidnight(),
        prizes: SPIN_PRIZES,
        jackpot: 1000,
        network: "Pi Testnet",
        dayKey
      });
    } catch (error) {
      console.error("SPIN STATUS ERROR:", error);
      res.status(500).json({
        ok: false,
        error: "Unable to load spin status."
      });
    }
  }
);

// Alias used by some frontends
app.get(
  "/api/daily/status",
  requireAuth,
  async (req, res) => {
    try {
      const dayKey = getUtcDayKey();

      const result = await pool.query(
        `
        SELECT COUNT(*)::INT AS used
        FROM amt_spins
        WHERE member_id = $1
          AND day_key = $2
        `,
        [req.member.id, dayKey]
      );

      const spinsUsed = Number(result.rows[0]?.used || 0);
      const spinsLeft = Math.max(0, SPIN_MAX_PER_DAY - spinsUsed);

      res.json({
        ok: true,
        canClaim: spinsLeft > 0,
        spinsLeft,
        spinsUsed,
        maxSpins: SPIN_MAX_PER_DAY,
        secondsUntilReset: secondsUntilNextUtcMidnight(),
        prizes: SPIN_PRIZES
      });
    } catch (error) {
      console.error("DAILY STATUS ERROR:", error);
      res.status(500).json({
        ok: false,
        error: "Unable to load daily status."
      });
    }
  }
);

app.post(
  "/api/spin/claim",
  requireAuth,
  async (req, res) => {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      await client.query(
        `
        SELECT id
        FROM members
        WHERE id = $1
        FOR UPDATE
        `,
        [req.member.id]
      );

      const dayKey = getUtcDayKey();

      // Member row already locked above — count without FOR UPDATE
      // (PostgreSQL does not allow FOR UPDATE with aggregate COUNT)
      const usedResult = await client.query(
        `
        SELECT COUNT(*)::INT AS used
        FROM amt_spins
        WHERE member_id = $1
          AND day_key = $2
        `,
        [req.member.id, dayKey]
      );

      const spinsUsed = Number(usedResult.rows[0]?.used || 0);

      if (spinsUsed >= SPIN_MAX_PER_DAY) {
        await client.query("ROLLBACK");
        return res.status(429).json({
          ok: false,
          error: "No spins left today. Resets at UTC midnight.",
          spinsLeft: 0,
          spinsUsed,
          maxSpins: SPIN_MAX_PER_DAY,
          secondsUntilReset: secondsUntilNextUtcMidnight()
        });
      }

      const prize = pickWeightedSpinPrize();
      const amount = prize.amount;
      const reference = makeReference("AMT-SPIN");

      await client.query(
        `
        INSERT INTO amt_spins
          (member_id, day_key, amount, prize_index, reference)
        VALUES
          ($1, $2, $3, $4, $5)
        `,
        [req.member.id, dayKey, amount, prize.index, reference]
      );

      await client.query(
        `
        INSERT INTO amt_ledger
          (member_id, amount, type, reference)
        VALUES
          ($1, $2, 'SPIN_REWARD', $3)
        `,
        [req.member.id, amount, reference]
      );

      await client.query("COMMIT");

      const balance = await getBalance(req.member.id);
      const spinsLeft = Math.max(0, SPIN_MAX_PER_DAY - (spinsUsed + 1));
      const jackpot = amount >= 1000;

      res.json({
        ok: true,
        amount,
        prize: amount,
        prizeIndex: prize.index,
        jackpot,
        reference,
        balance,
        spinsLeft,
        spinsUsed: spinsUsed + 1,
        maxSpins: SPIN_MAX_PER_DAY,
        secondsUntilReset: secondsUntilNextUtcMidnight(),
        message: jackpot
          ? `JACKPOT! +${amount} AMT`
          : `Spin +${amount} AMT`,
        network: "Pi Testnet"
      });
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {}

      console.error("SPIN CLAIM ERROR:", error);

      res.status(500).json({
        ok: false,
        error: error.message || "Unable to claim spin reward."
      });
    } finally {
      client.release();
    }
  }
);

// Spin claim aliases (frontend fallbacks)
async function handleSpinClaim(req, res) {
  // Delegate by re-calling the same logic via synthetic request is hard;
  // instead mount identical route handlers below by sharing the function.
  return app._router; // placeholder — real aliases registered next
}

app.post("/api/daily/spin", requireAuth, async (req, res, next) => {
  req.url = "/api/spin/claim";
  // Direct: invoke same body by internal fetch-style — copy minimal
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT id FROM members WHERE id = $1 FOR UPDATE`, [req.member.id]);
    const dayKey = getUtcDayKey();
    const usedResult = await client.query(
      `SELECT COUNT(*)::INT AS used FROM amt_spins WHERE member_id = $1 AND day_key = $2`,
      [req.member.id, dayKey]
    );
    const spinsUsed = Number(usedResult.rows[0]?.used || 0);
    if (spinsUsed >= SPIN_MAX_PER_DAY) {
      await client.query("ROLLBACK");
      return res.status(429).json({
        ok: false,
        error: "No spins left today. Resets at UTC midnight.",
        spinsLeft: 0,
        spinsUsed,
        maxSpins: SPIN_MAX_PER_DAY,
        secondsUntilReset: secondsUntilNextUtcMidnight()
      });
    }
    const prize = pickWeightedSpinPrize();
    const amount = prize.amount;
    const reference = makeReference("AMT-SPIN");
    await client.query(
      `INSERT INTO amt_spins (member_id, day_key, amount, prize_index, reference) VALUES ($1,$2,$3,$4,$5)`,
      [req.member.id, dayKey, amount, prize.index, reference]
    );
    await client.query(
      `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'SPIN_REWARD',$3)`,
      [req.member.id, amount, reference]
    );
    await client.query("COMMIT");
    const balance = await getBalance(req.member.id);
    const spinsLeft = Math.max(0, SPIN_MAX_PER_DAY - (spinsUsed + 1));
    const jackpot = amount >= 1000;
    res.json({
      ok: true,
      amount,
      prize: amount,
      prizeIndex: prize.index,
      jackpot,
      reference,
      balance,
      spinsLeft,
      spinsUsed: spinsUsed + 1,
      maxSpins: SPIN_MAX_PER_DAY,
      secondsUntilReset: secondsUntilNextUtcMidnight(),
      message: jackpot ? `JACKPOT! +${amount} AMT` : `Spin +${amount} AMT`,
      network: "Pi Testnet"
    });
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("SPIN ALIAS ERROR:", error);
    res.status(500).json({ ok: false, error: error.message || "Unable to claim spin reward." });
  } finally {
    client.release();
  }
});
app.post("/api/rewards/spin", requireAuth, (req, res) => {
  // forward to /api/daily/spin handler by calling same path logic
  req.url = "/api/daily/spin";
  app.handle(req, res);
});
app.post("/api/daily/claim", requireAuth, (req, res) => {
  req.url = "/api/daily/spin";
  app.handle(req, res);
});

/* =========================================================
MINING
========================================================= */

app.post(
  "/api/mining/start",
  requireAuth,
  async (req, res) => {
    const active =
      await pool.query(
        `
        SELECT *
        FROM mining_sessions
        WHERE
          member_id = $1
          AND status = 'ACTIVE'
        ORDER BY
          started_at DESC
        LIMIT 1
        `,
        [req.member.id]
      );

    if (
      active.rows.length
    ) {
      return res
        .status(409)
        .json({
          ok: false,
          error:
            "Mining session is already active.",
          session:
            active.rows[0]
        });
    }

    const start =
      new Date();

    const end =
      new Date(
        start.getTime() +
        MINING_DURATION_SECONDS *
          1000
      );

    const result =
      await pool.query(
        `
        INSERT INTO mining_sessions
          (
            member_id,
            started_at,
            ends_at,
            status,
            rate,
            claimed_amount
          )
        VALUES
          (
            $1,
            $2,
            $3,
            'ACTIVE',
            $4,
            0
          )

        RETURNING *
        `,
        [
          req.member.id,
          start,
          end,
          AMT_MINING_RATE
        ]
      );

    res.json({
      ok: true,

      session:
        result.rows[0],

      rate:
        AMT_MINING_RATE,

      durationSeconds:
        MINING_DURATION_SECONDS,

      maximumBaseReward:
        MAXIMUM_BASE_REWARD
    });
  }
);

app.get(
  "/api/mining/status",
  requireAuth,
  async (req, res) => {
    const result =
      await pool.query(
        `
        SELECT *
        FROM mining_sessions
        WHERE
          member_id = $1
          AND status = 'ACTIVE'
        ORDER BY
          started_at DESC
        LIMIT 1
        `,
        [req.member.id]
      );

    const balance =
      await getBalance(
        req.member.id
      );

    if (
      !result.rows.length
    ) {
      return res.json({
        ok: true,

        active:
          false,

        completed:
          false,

        earned:
          0,

        balance
      });
    }

    const session =
      result.rows[0];

    const started =
      new Date(
        session.started_at
      ).getTime();

    const ends =
      new Date(
        session.ends_at
      ).getTime();

    const current =
      Date.now();

    const elapsedSeconds =
      Math.max(
        0,
        Math.min(
          MINING_DURATION_SECONDS,
          (current - started) /
            1000
        )
      );

    const earned =
      Math.min(
        MAXIMUM_BASE_REWARD,
        Number(
          (
            elapsedSeconds /
              3600 *
            Number(
              session.rate
            )
          ).toFixed(8)
        )
      );

    const completed =
      current >= ends;

    res.json({
      ok: true,

      active:
        true,

      completed,

      session,

      earned,

      balance,

      rate:
        Number(
          session.rate
        ),

      remainingSeconds:
        Math.max(
          0,
          Math.ceil(
            (ends - current) /
              1000
          )
        )
    });
  }
);

app.post(
  "/api/mining/claim",
  requireAuth,
  async (req, res) => {
    const client =
      await pool.connect();

    try {
      await client.query(
        "BEGIN"
      );

      await client.query(
        `
        SELECT id
        FROM members
        WHERE id = $1
        FOR UPDATE
        `,
        [req.member.id]
      );

      const sessionResult =
        await client.query(
          `
          SELECT *
          FROM mining_sessions
          WHERE
            member_id = $1
            AND status = 'ACTIVE'
          ORDER BY
            started_at DESC
          LIMIT 1
          FOR UPDATE
          `,
          [req.member.id]
        );

      if (
        !sessionResult.rows.length
      ) {
        await client.query(
          "ROLLBACK"
        );

        return res
          .status(404)
          .json({
            ok: false,
            error:
              "No active mining session."
          });
      }

      const session =
        sessionResult.rows[0];

      const ends =
        new Date(
          session.ends_at
        ).getTime();

      if (
        Date.now() < ends
      ) {
        await client.query(
          "ROLLBACK"
        );

        return res
          .status(400)
          .json({
            ok: false,

            error:
              "Mining session is not yet complete.",

            remainingSeconds:
              Math.ceil(
                (ends -
                  Date.now()) /
                  1000
              )
          });
      }

      const reward =
        Number(
          (
            Number(
              session.rate
            ) * 24
          ).toFixed(8)
        );

      const reference =
        makeReference(
          "AMT-MINING"
        );

      await client.query(
        `
        INSERT INTO amt_ledger
          (
            member_id,
            amount,
            type,
            reference
          )
        VALUES
          (
            $1,
            $2,
            'MINING_REWARD',
            $3
          )
        `,
        [
          req.member.id,
          reward,
          reference
        ]
      );

      await client.query(
        `
        UPDATE mining_sessions
        SET
          status = 'COMPLETED',
          claimed_amount = $1
        WHERE id = $2
        `,
        [
          reward,
          session.id
        ]
      );

      await client.query(
        "COMMIT"
      );

      const balance =
        await getBalance(
          req.member.id
        );

      res.json({
        ok: true,

        reward,

        reference,

        balance,

        status:
          "COMPLETED"
      });

    } catch (error) {
      try {
        await client.query(
          "ROLLBACK"
        );
      } catch {}

      console.error(
        "MINING CLAIM ERROR:",
        error
      );

      res
        .status(500)
        .json({
          ok: false,
          error:
            "Unable to claim mining reward."
        });

    } finally {
      client.release();
    }
  }
);

/* =========================================================
REFERRAL
========================================================= */

async function addReferralToSecurityCircle(
  client,
  ownerMemberId,
  referredMemberId
) {
  if (
    Number(ownerMemberId) ===
    Number(referredMemberId)
  ) {
    return false;
  }

  const countResult =
    await client.query(
      `
      SELECT
        COUNT(*)::INT AS count
      FROM security_circle
      WHERE
        owner_member_id = $1
        AND status = 'ACTIVE'
      `,
      [ownerMemberId]
    );

  const count =
    Number(
      countResult.rows[0]?.count || 0
    );

  const existing =
    await client.query(
      `
      SELECT id
      FROM security_circle
      WHERE
        owner_member_id = $1
        AND member_id = $2
      LIMIT 1
      `,
      [
        ownerMemberId,
        referredMemberId
      ]
    );

  if (
    existing.rows.length
  ) {
    await client.query(
      `
      UPDATE security_circle
      SET status = 'ACTIVE'
      WHERE id = $1
      `,
      [
        existing.rows[0].id
      ]
    );

    return true;
  }

  if (
    count >=
    MAX_SECURITY_CIRCLE
  ) {
    return false;
  }

  await client.query(
    `
    INSERT INTO security_circle
      (
        owner_member_id,
        member_id,
        status
      )
    VALUES
      (
        $1,
        $2,
        'ACTIVE'
      )
    `,
    [
      ownerMemberId,
      referredMemberId
    ]
  );

  return true;
}

app.post(
  "/api/referral/link",
  requireAuth,
  async (req, res) => {
    const referredMemberId =
      Number(
        req.body?.referralMemberId
      );

    if (
      !Number.isInteger(
        referredMemberId
      )
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "Valid referralMemberId is required."
        });
    }

    if (
      referredMemberId ===
      Number(req.member.id)
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "You cannot refer yourself."
        });
    }

    const client =
      await pool.connect();

    try {
      await client.query(
        "BEGIN"
      );

      const memberCheck =
        await client.query(
          `
          SELECT id
          FROM members
          WHERE id = $1
          LIMIT 1
          `,
          [referredMemberId]
        );

      if (
        !memberCheck.rows.length
      ) {
        throw new HttpError(
          404,
          "Pioneer member was not found."
        );
      }

      const existing =
        await client.query(
          `
          SELECT id
          FROM referrals
          WHERE
            referred_member_id = $1
          LIMIT 1
          `,
          [referredMemberId]
        );

      if (
        existing.rows.length
      ) {
        await client.query(
          "ROLLBACK"
        );

        return res
          .status(409)
          .json({
            ok: false,
            error:
              "This Pioneer already has a referrer."
          });
      }

      await client.query(
        `
        INSERT INTO referrals
          (
            referrer_member_id,
            referred_member_id,
            status
          )
        VALUES
          (
            $1,
            $2,
            'ACTIVE'
          )
        `,
        [
          req.member.id,
          referredMemberId
        ]
      );

      const addedToCircle =
        await addReferralToSecurityCircle(
          client,
          req.member.id,
          referredMemberId
        );

      await client.query(
        "COMMIT"
      );

      res.json({
        ok: true,

        linked:
          true,

        addedToSecurityCircle:
          addedToCircle
      });

    } catch (error) {
      try {
        await client.query(
          "ROLLBACK"
        );
      } catch {}

      if (
        error.code ===
        "23505"
      ) {
        return res
          .status(409)
          .json({
            ok: false,
            error:
              "Referral is already linked."
          });
      }

      console.error(
        "REFERRAL ERROR:",
        error
      );

      res
        .status(
          error.status || 500
        )
        .json({
          ok: false,
          error:
            error.message ||
            "Unable to link referral."
        });

    } finally {
      client.release();
    }
  }
);

app.post(
  "/api/referral/auto-link",
  async (req, res) => {
    try {
      const token =
        String(
          req.body?.accessToken || ""
        ).trim();

      const referralUsername =
        cleanUsername(
          req.body?.referralUsername
        );

      if (!token) {
        return res
          .status(401)
          .json({
            ok: false,
            error:
              "Pi access token is required."
          });
      }

      if (!referralUsername) {
        return res
          .status(400)
          .json({
            ok: false,
            error:
              "Referral username is required."
          });
      }

      const auth =
        await getAuthenticatedMember(
          token
        );

      const client =
        await pool.connect();

      try {
        await client.query(
          "BEGIN"
        );

        const referrer =
          await client.query(
            `
            SELECT *
            FROM members
            WHERE
              LOWER(username) =
              LOWER($1)
            LIMIT 1
            `,
            [referralUsername]
          );

        if (
          !referrer.rows.length
        ) {
          await client.query(
            "ROLLBACK"
          );

          return res
            .status(404)
            .json({
              ok: false,
              error:
                "Referral username not found."
            });
        }

        const referrerMember =
          referrer.rows[0];

        if (
          Number(
            referrerMember.id
          ) ===
          Number(
            auth.member.id
          )
        ) {
          await client.query(
            "ROLLBACK"
          );

          return res
            .status(400)
            .json({
              ok: false,
              error:
                "You cannot use your own username."
            });
        }

        const existing =
          await client.query(
            `
            SELECT *
            FROM referrals
            WHERE
              referred_member_id = $1
            LIMIT 1
            `,
            [auth.member.id]
          );

        if (
          existing.rows.length
        ) {
          await client.query(
            "ROLLBACK"
          );

          return res.json({
            ok: true,
            linked: false,
            alreadyLinked:
              true
          });
        }

        await client.query(
          `
          INSERT INTO referrals
            (
              referrer_member_id,
              referred_member_id,
              status
            )
          VALUES
            (
              $1,
              $2,
              'ACTIVE'
            )
          `,
          [
            referrerMember.id,
            auth.member.id
          ]
        );

        const addedToCircle =
          await addReferralToSecurityCircle(
            client,
            referrerMember.id,
            auth.member.id
          );

        await client.query(
          "COMMIT"
        );

        return res.json({
          ok: true,

          linked:
            true,

          referrerUsername:
            referrerMember.username,

          addedToSecurityCircle:
            addedToCircle
        });

      } catch (error) {
        try {
          await client.query(
            "ROLLBACK"
          );
        } catch {}

        throw error;

      } finally {
        client.release();
      }

    } catch (error) {
      console.error(
        "AUTO REFERRAL ERROR:",
        error
      );

      res
        .status(
          error.status || 500
        )
        .json({
          ok: false,
          error:
            error.message ||
            "Unable to auto-link referral."
        });
    }
  }
);

app.get(
  "/api/referral/status",
  requireAuth,
  async (req, res) => {
    const countResult =
      await pool.query(
        `
        SELECT
          COUNT(*)::INT AS count
        FROM referrals
        WHERE
          referrer_member_id = $1
          AND status = 'ACTIVE'
        `,
        [req.member.id]
      );

    const activeMiners =
      await pool.query(
        `
        SELECT
          COUNT(*)::INT AS count
        FROM referrals r
        JOIN mining_sessions ms
          ON ms.member_id =
             r.referred_member_id
        WHERE
          r.referrer_member_id = $1
          AND r.status = 'ACTIVE'
          AND ms.status = 'ACTIVE'
          AND NOW() < ms.ends_at
        `,
        [req.member.id]
      );

    const referrals =
      await pool.query(
        `
        SELECT

          m.username,
          m.pi_uid,
          r.status,
          r.created_at,

          EXISTS (
            SELECT 1
            FROM mining_sessions ms
            WHERE
              ms.member_id = m.id
              AND ms.status = 'ACTIVE'
              AND NOW() < ms.ends_at
          ) AS mining

        FROM referrals r

        JOIN members m
          ON m.id =
             r.referred_member_id

        WHERE
          r.referrer_member_id = $1

        ORDER BY
          r.created_at DESC
        `,
        [req.member.id]
      );

    const referralCount = Number(
      countResult.rows[0]?.count || 0
    );

    const tierInfo = getTierByReferrals(referralCount);

    const code = req.member.username || "";

    res.json({
      ok: true,

      username: code,

      // Multiple field names for frontend compatibility
      referralCode: code,
      code: code,
      inviteCode: code,
      referral_code: code,
      invite_code: code,

      // Referral link (frontend can also build its own)
      referralLink: code ? `https://bonene28.github.io/?ref=${code}` : "",
      referral_link: code ? `https://bonene28.github.io/?ref=${code}` : "",
      link: code ? `https://bonene28.github.io/?ref=${code}` : "",

      referralCount,

      maxDirectReferrals: "UNLIMITED",

      activeMiners: Number(
        activeMiners.rows[0]?.count || 0
      ),

      // Tier system (Bronze → Legend)
      tier: {
        id: tierInfo.current.id,
        name: tierInfo.current.name,
        color: tierInfo.current.color,
        minReferrals: tierInfo.current.minReferrals,
        next: tierInfo.next
          ? {
              id: tierInfo.next.id,
              name: tierInfo.next.name,
              minReferrals: tierInfo.next.minReferrals
            }
          : null,
        referralsToNext: tierInfo.referralsToNext
      },

      tiers: TIER_LEVELS,

      referrals: referrals.rows
    });
  }
);

/* =========================================================
SECURITY CIRCLE
========================================================= */

app.post(
  "/api/security-circle/add",
  requireAuth,
  async (req, res) => {
    const memberId =
      Number(
        req.body?.memberId
      );

    if (
      !Number.isInteger(
        memberId
      )
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "Valid memberId is required."
        });
    }

    if (
      memberId ===
      Number(req.member.id)
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "You cannot add yourself."
        });
    }

    const client =
      await pool.connect();

    try {
      await client.query(
        "BEGIN"
      );

      const memberCheck =
        await client.query(
          `
          SELECT id
          FROM members
          WHERE id = $1
          LIMIT 1
          `,
          [memberId]
        );

      if (
        !memberCheck.rows.length
      ) {
        throw new HttpError(
          404,
          "Pioneer member was not found."
        );
      }

      const added =
        await addReferralToSecurityCircle(
          client,
          req.member.id,
          memberId
        );

      if (!added) {
        await client.query(
          "ROLLBACK"
        );

        return res
          .status(409)
          .json({
            ok: false,
            error:
              "Security Circle is full. Maximum 5 members."
          });
      }

      await client.query(
        "COMMIT"
      );

      res.json({
        ok: true,
        added: true
      });

    } catch (error) {
      try {
        await client.query(
          "ROLLBACK"
        );
      } catch {}

      console.error(
        "SECURITY ADD ERROR:",
        error
      );

      res
        .status(
          error.status || 500
        )
        .json({
          ok: false,
          error:
            error.message ||
            "Unable to add Security Circle member."
        });

    } finally {
      client.release();
    }
  }
);

app.get(
  "/api/security-circle/status",
  requireAuth,
  async (req, res) => {
    const result =
      await pool.query(
        `
        SELECT

          m.id,
          m.username,
          m.pi_uid,

          sc.status,
          sc.created_at,

          EXISTS (
            SELECT 1
            FROM mining_sessions ms
            WHERE
              ms.member_id = m.id
              AND ms.status = 'ACTIVE'
              AND NOW() < ms.ends_at
          ) AS mining

        FROM security_circle sc

        JOIN members m
          ON m.id =
             sc.member_id

        WHERE
          sc.owner_member_id = $1
          AND sc.status = 'ACTIVE'

        ORDER BY
          sc.created_at ASC
        `,
        [req.member.id]
      );

    res.json({
      ok: true,

      maxMembers:
        MAX_SECURITY_CIRCLE,

      count:
        result.rows.length,

      members:
        result.rows
    });
  }
);

/* =========================================================
STAKING POOLS
========================================================= */

app.get(
  "/api/staking/pools",
  async (req, res) => {
    res.json({
      ok: true,

      network:
        "Pi Testnet",

      environment:
        "TESTNET",

      minimumStake:
        STAKING_MIN_AMOUNT_AMT,

      compounding:
        false,

      pools:
        Object.values(
          STAKING_POOLS
        )
    });
  }
);

/* =========================================================
STAKING STATUS
========================================================= */

app.get(
  "/api/staking/status",
  requireAuth,
  async (req, res) => {
    try {
      const balance =
        await getBalance(
          req.member.id
        );

      const summary =
        await getStakingSummary(
          req.member.id
        );

      const result =
        await pool.query(
          `
          SELECT

            id,
            pool_id,
            principal,
            reward_rate,
            reward_amount,
            started_at,
            unlock_at,
            status,
            unstaked_at,
            created_at

          FROM amt_stakes

          WHERE member_id = $1

          ORDER BY
            created_at DESC

          LIMIT 100
          `,
          [req.member.id]
        );

      const stakes =
        result.rows.map(
          stake => {
            const poolInfo =
              STAKING_POOLS[
                stake.pool_id
              ];

            const unlockTime =
              new Date(
                stake.unlock_at
              ).getTime();

            const unlocked =
              Date.now() >=
              unlockTime;

            const remainingSeconds =
              Math.max(
                0,
                Math.ceil(
                  (
                    unlockTime -
                    Date.now()
                  ) / 1000
                )
              );

            return {
              id:
                stake.id,

              poolId:
                stake.pool_id,

              poolName:
                poolInfo?.name ||
                stake.pool_id,

              lockDays:
                poolInfo?.lockDays ||
                null,

              rewardPercent:
                Number(
                  stake.reward_rate
                ),

              principal:
                Number(
                  stake.principal
                ),

              reward:
                Number(
                  stake.reward_amount
                ),

              totalAtUnlock:
                Number(
                  (
                    Number(
                      stake.principal
                    ) +
                    Number(
                      stake.reward_amount
                    )
                  ).toFixed(8)
                ),

              startedAt:
                stake.started_at,

              unlockAt:
                stake.unlock_at,

              remainingSeconds,

              unlocked,

              status:
                stake.status,

              canUnstake:
                stake.status ===
                  "ACTIVE" &&
                unlocked,

              unstakedAt:
                stake.unstaked_at,

              createdAt:
                stake.created_at
            };
          }
        );

      const portfolioBalance =
        Number(
          (
            balance +
            summary.stakedPrincipal
          ).toFixed(8)
        );

      res.json({
        ok: true,

        network:
          "Pi Testnet",

        environment:
          "TESTNET",

        minimumStake:
          STAKING_MIN_AMOUNT_AMT,

        availableBalance:
          balance,

        stakedPrincipal:
          summary.stakedPrincipal,

        pendingRewards:
          summary.pendingRewards,

        portfolioBalance,

        activeStakeCount:
          stakes.filter(
            stake =>
              stake.status ===
              "ACTIVE"
          ).length,

        pools:
          Object.values(
            STAKING_POOLS
          ),

        stakes
      });

    } catch (error) {
      console.error(
        "STAKING STATUS ERROR:",
        error
      );

      res
        .status(500)
        .json({
          ok: false,
          error:
            "Unable to load staking status."
        });
    }
  }
);

/* =========================================================
CREATE STAKE
========================================================= */

app.post(
  "/api/staking/stake",
  requireAuth,
  async (req, res) => {
    const poolId =
      String(
        req.body?.poolId || ""
      )
        .trim()
        .toUpperCase();

    const amount =
      validAmount(
        req.body?.amount
      );

    const selectedPool =
      STAKING_POOLS[
        poolId
      ];

    if (!selectedPool) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "Invalid staking pool."
        });
    }

    if (amount === null) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "Invalid AMT amount."
        });
    }

    if (
      amount <
      STAKING_MIN_AMOUNT_AMT
    ) {
      return res
        .status(400)
        .json({
          ok: false,

          error:
            `Minimum stake is ${STAKING_MIN_AMOUNT_AMT} AMT.`
        });
    }

    const client =
      await pool.connect();

    try {
      await client.query(
        "BEGIN"
      );

      await client.query(
        `
        SELECT id
        FROM members
        WHERE id = $1
        FOR UPDATE
        `,
        [req.member.id]
      );

      const balance =
        await getBalance(
          req.member.id,
          client
        );

      if (
        balance < amount
      ) {
        throw new HttpError(
          400,
          "Insufficient AMT balance.",
          {
            balance,
            requested:
              amount
          }
        );
      }

      const rewardRate =
        selectedPool
          .rewardPercent / 100;

      const reward =
        Number(
          (
            amount *
            rewardRate
          ).toFixed(8)
        );

      const startedAt =
        new Date();

      const unlockAt =
        new Date(
          startedAt.getTime() +
          selectedPool.lockDays *
            24 *
            60 *
            60 *
            1000
        );

      const reference =
        makeReference(
          "AMT-STAKE"
        );

      const stakeResult =
        await client.query(
          `
          INSERT INTO amt_stakes
            (
              member_id,
              pool_id,
              principal,
              reward_rate,
              reward_amount,
              started_at,
              unlock_at,
              status
            )
          VALUES
            (
              $1,
              $2,
              $3,
              $4,
              $5,
              $6,
              $7,
              'ACTIVE'
            )

          RETURNING *
          `,
          [
            req.member.id,
            selectedPool.id,
            amount,
            rewardRate,
            reward,
            startedAt,
            unlockAt
          ]
        );

      await client.query(
        `
        INSERT INTO amt_ledger
          (
            member_id,
            amount,
            type,
            reference
          )
        VALUES
          (
            $1,
            $2,
            'STAKING_LOCK',
            $3
          )
        `,
        [
          req.member.id,
          -amount,
          reference
        ]
      );

      await client.query(
        "COMMIT"
      );

      const newBalance =
        await getBalance(
          req.member.id
        );

      res.json({
        ok: true,

        staked:
          true,

        stake: {
          id:
            stakeResult.rows[0].id,

          poolId:
            selectedPool.id,

          poolName:
            selectedPool.name,

          lockDays:
            selectedPool.lockDays,

          principal:
            amount,

          rewardPercent:
            selectedPool.rewardPercent,

          reward,

          totalAtUnlock:
            Number(
              (
                amount +
                reward
              ).toFixed(8)
            ),

          startedAt,

          unlockAt,

          status:
            "ACTIVE"
        },

        balance:
          newBalance,

        network:
          "Pi Testnet",

        environment:
          "TESTNET"
      });

    } catch (error) {
      try {
        await client.query(
          "ROLLBACK"
        );
      } catch {}

      console.error(
        "STAKE ERROR:",
        error
      );

      res
        .status(
          error.status || 500
        )
        .json({
          ok: false,

          error:
            error.message ||
            "Unable to create stake.",

          ...(error.extra || {})
        });

    } finally {
      client.release();
    }
  }
);

/* =========================================================
UNSTAKE
========================================================= */

app.post(
  "/api/staking/unstake",
  requireAuth,
  async (req, res) => {
    const stakeId =
      Number(
        req.body?.stakeId
      );

    if (
      !Number.isInteger(
        stakeId
      ) ||
      stakeId <= 0
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "Valid stakeId is required."
        });
    }

    const client =
      await pool.connect();

    try {
      await client.query(
        "BEGIN"
      );

      await client.query(
        `
        SELECT id
        FROM members
        WHERE id = $1
        FOR UPDATE
        `,
        [req.member.id]
      );

      const stakeResult =
        await client.query(
          `
          SELECT *
          FROM amt_stakes
          WHERE
            id = $1
            AND member_id = $2
          FOR UPDATE
          `,
          [
            stakeId,
            req.member.id
          ]
        );

      if (
        !stakeResult.rows.length
      ) {
        throw new HttpError(
          404,
          "Stake not found."
        );
      }

      const stake =
        stakeResult.rows[0];

      if (
        stake.status !==
        "ACTIVE"
      ) {
        throw new HttpError(
          409,
          "This stake has already been processed."
        );
      }

      const unlockTime =
        new Date(
          stake.unlock_at
        ).getTime();

      if (
        Date.now() <
        unlockTime
      ) {
        throw new HttpError(
          400,
          "Stake is still locked.",
          {
            unlockAt:
              stake.unlock_at,

            remainingSeconds:
              Math.ceil(
                (
                  unlockTime -
                  Date.now()
                ) / 1000
              )
          }
        );
      }

      const principal =
        Number(
          stake.principal
        );

      const reward =
        Number(
          stake.reward_amount
        );

      const total =
        Number(
          (
            principal +
            reward
          ).toFixed(8)
        );

      const reference =
        makeReference(
          "AMT-UNSTAKE"
        );

      await client.query(
        `
        INSERT INTO amt_ledger
          (
            member_id,
            amount,
            type,
            reference
          )
        VALUES
          (
            $1,
            $2,
            'STAKING_PAYOUT',
            $3
          )
        `,
        [
          req.member.id,
          total,
          reference
        ]
      );

      await client.query(
        `
        UPDATE amt_stakes
        SET
          status = 'COMPLETED',
          unstaked_at = NOW()
        WHERE id = $1
        `,
        [stakeId]
      );

      await client.query(
        "COMMIT"
      );

      const balance =
        await getBalance(
          req.member.id
        );

      res.json({
        ok: true,

        unstaked:
          true,

        stakeId,

        principal,

        reward,

        total,

        reference,

        balance,

        status:
          "COMPLETED",

        network:
          "Pi Testnet",

        environment:
          "TESTNET"
      });

    } catch (error) {
      try {
        await client.query(
          "ROLLBACK"
        );
      } catch {}

      console.error(
        "UNSTAKE ERROR:",
        error
      );

      res
        .status(
          error.status || 500
        )
        .json({
          ok: false,

          error:
            error.message ||
            "Unable to unstake.",

          ...(error.extra || {})
        });

    } finally {
      client.release();
    }
  }
);

/* =========================================================
STAKING HISTORY
========================================================= */

app.get(
  "/api/staking/history",
  requireAuth,
  async (req, res) => {
    try {
      const result =
        await pool.query(
          `
          SELECT

            id,
            pool_id,
            principal,
            reward_rate,
            reward_amount,
            started_at,
            unlock_at,
            status,
            unstaked_at,
            created_at

          FROM amt_stakes

          WHERE member_id = $1

          ORDER BY
            created_at DESC

          LIMIT 100
          `,
          [req.member.id]
        );

      const history =
        result.rows.map(
          stake => ({
            id:
              stake.id,

            poolId:
              stake.pool_id,

            pool:
              STAKING_POOLS[
                stake.pool_id
              ] || null,

            principal:
              Number(
                stake.principal
              ),

            rewardPercent:
              Number(
                stake.reward_rate
              ),

            reward:
              Number(
                stake.reward_amount
              ),

            total:
              Number(
                (
                  Number(
                    stake.principal
                  ) +
                  Number(
                    stake.reward_amount
                  )
                ).toFixed(8)
              ),

            startedAt:
              stake.started_at,

            unlockAt:
              stake.unlock_at,

            status:
              stake.status,

            unstakedAt:
              stake.unstaked_at,

            createdAt:
              stake.created_at
          })
        );

      res.json({
        ok: true,

        network:
          "Pi Testnet",

        history
      });

    } catch (error) {
      console.error(
        "STAKING HISTORY ERROR:",
        error
      );

      res
        .status(500)
        .json({
          ok: false,
          error:
            "Unable to load staking history."
        });
    }
  }
);

/* =========================================================
PRIVATE PI TESTNET MARKETPLACE
========================================================= */

app.get(
  "/api/market/test-product",
  async (req, res) => {
    res.json({
      ok: true,

      product: {
        id:
          MARKET_TEST_PRODUCT_ID,

        name:
          "AMT Test Pet",

        description:
          "Private AMT Pi Testnet marketplace test item.",

        pricePi:
          MARKET_TEST_PRICE_PI,

        currency:
          "Pi",

        network:
          "Pi Testnet",

        environment:
          "TESTNET"
      }
    });
  }
);

/* =========================================================
PI PAYMENT API
========================================================= */

async function piPaymentRequest(
  path,
  method = "GET",
  body = null
) {
  if (!PI_API_KEY) {
    throw new Error(
      "PI_API_KEY is not configured."
    );
  }

  const response =
    await fetch(
      `${PI_PAYMENT_API_BASE}${path}`,
      {
        method,

        headers: {
          Accept:
            "application/json",

          "Content-Type":
            "application/json",

          Authorization:
            `Key ${PI_API_KEY}`
        },

        body:
          body === null
            ? undefined
            : JSON.stringify(body)
      }
    );

  const text =
    await response.text();

  let data;

  try {
    data = JSON.parse(text);
  } catch {
    data = {
      raw: text
    };
  }

  if (!response.ok) {
    const error =
      new Error(
        data?.error ||
        data?.message ||
        `Pi Payment API error ${response.status}`
      );

    error.status =
      response.status;

    throw error;
  }

  return data;
}

/* =========================================================
MARKETPLACE PAYMENT APPROVE
========================================================= */

app.post(
  "/api/market/payment/approve",
  requireAuth,
  async (req, res) => {
    try {
      const paymentId =
        String(
          req.body?.paymentId || ""
        ).trim();

      const productId =
        String(
          req.body?.productId || ""
        ).trim();

      const amount =
        Number(
          req.body?.amount
        );

      if (!paymentId) {
        return res
          .status(400)
          .json({
            ok: false,
            error:
              "Payment ID is required."
          });
      }

      if (
        productId !==
        MARKET_TEST_PRODUCT_ID
      ) {
        return res
          .status(400)
          .json({
            ok: false,
            error:
              "Invalid test product."
          });
      }

      if (
        !Number.isFinite(amount) ||
        amount !==
          MARKET_TEST_PRICE_PI
      ) {
        return res
          .status(400)
          .json({
            ok: false,
            error:
              "Invalid test price."
          });
      }

      const payment =
        await piPaymentRequest(
          `/v2/payments/${encodeURIComponent(
            paymentId
          )}`,
          "GET"
        );

      if (
        Number(
          payment.amount
        ) !==
        MARKET_TEST_PRICE_PI
      ) {
        return res
          .status(400)
          .json({
            ok: false,
            error:
              "Payment amount does not match test product."
          });
      }

      await piPaymentRequest(
        `/v2/payments/${encodeURIComponent(
          paymentId
        )}/approve`,
        "POST"
      );

      const saved =
        await pool.query(
          `
          INSERT INTO marketplace_payments
            (
              pi_payment_id,
              member_id,
              product_id,
              amount,
              status
            )
          VALUES
            (
              $1,
              $2,
              $3,
              $4,
              'APPROVED'
            )

          ON CONFLICT (
            pi_payment_id
          )

          DO UPDATE SET
            status = 'APPROVED'

          RETURNING *
          `,
          [
            paymentId,
            req.member.id,
            productId,
            amount
          ]
        );

      res.json({
        ok: true,

        approved:
          true,

        payment:
          saved.rows[0]
      });

    } catch (error) {
      console.error(
        "MARKET APPROVE ERROR:",
        error
      );

      res
        .status(
          error.status || 500
        )
        .json({
          ok: false,
          error:
            error.message ||
            "Unable to approve payment."
        });
    }
  }
);

/* =========================================================
MARKETPLACE PAYMENT COMPLETE
========================================================= */

app.post(
  "/api/market/payment/complete",
  requireAuth,
  async (req, res) => {
    const client =
      await pool.connect();

    try {
      const paymentId =
        String(
          req.body?.paymentId || ""
        ).trim();

      if (!paymentId) {
        return res
          .status(400)
          .json({
            ok: false,
            error:
              "Payment ID is required."
          });
      }

      await client.query(
        "BEGIN"
      );

      const paymentResult =
        await client.query(
          `
          SELECT *
          FROM marketplace_payments
          WHERE
            pi_payment_id = $1
          LIMIT 1
          FOR UPDATE
          `,
          [paymentId]
        );

      if (
        !paymentResult.rows.length
      ) {
        await client.query(
          "ROLLBACK"
        );

        return res
          .status(404)
          .json({
            ok: false,
            error:
              "Marketplace payment not found."
          });
      }

      const payment =
        paymentResult.rows[0];

      if (
        Number(
          payment.member_id
        ) !==
        Number(
          req.member.id
        )
      ) {
        await client.query(
          "ROLLBACK"
        );

        return res
          .status(403)
          .json({
            ok: false,
            error:
              "Payment does not belong to this Pioneer."
          });
      }

      if (
        payment.product_id !==
        MARKET_TEST_PRODUCT_ID
      ) {
        await client.query(
          "ROLLBACK"
        );

        return res
          .status(400)
          .json({
            ok: false,
            error:
              "Invalid marketplace product."
          });
      }

      if (
        payment.status ===
        "COMPLETED"
      ) {
        await client.query(
          "COMMIT"
        );

        return res.json({
          ok: true,

          completed:
            true,

          alreadyCompleted:
            true,

          paymentId,

          productId:
            payment.product_id,

          network:
            "Pi Testnet"
        });
      }

      await piPaymentRequest(
        `/v2/payments/${encodeURIComponent(
          paymentId
        )}/complete`,
        "POST"
      );

      await client.query(
        `
        UPDATE marketplace_payments
        SET
          status = 'COMPLETED',
          completed_at = NOW()
        WHERE id = $1
        `,
        [payment.id]
      );

      await client.query(
        `
        INSERT INTO marketplace_purchases
          (
            payment_id,
            member_id,
            product_id
          )
        VALUES
          (
            $1,
            $2,
            $3
          )

        ON CONFLICT DO NOTHING
        `,
        [
          payment.id,
          req.member.id,
          payment.product_id
        ]
      );

      await client.query(
        "COMMIT"
      );

      res.json({
        ok: true,

        completed:
          true,

        paymentId,

        productId:
          payment.product_id,

        network:
          "Pi Testnet"
      });

    } catch (error) {
      try {
        await client.query(
          "ROLLBACK"
        );
      } catch {}

      console.error(
        "MARKET COMPLETE ERROR:",
        error
      );

      res
        .status(
          error.status || 500
        )
        .json({
          ok: false,
          error:
            error.message ||
            "Unable to complete payment."
        });

    } finally {
      client.release();
    }
  }
);

/* =========================================================
PURCHASES
========================================================= */

app.get(
  "/api/purchases",
  requireAuth,
  async (req, res) => {
    const result =
      await pool.query(
        `
        SELECT

          mp.id,
          mp.product_id,
          mp.created_at,

          p.pi_payment_id,
          p.amount,
          p.status

        FROM marketplace_purchases mp

        JOIN marketplace_payments p
          ON p.id =
             mp.payment_id

        WHERE
          mp.member_id = $1

        ORDER BY
          mp.created_at DESC
        `,
        [req.member.id]
      );

    res.json({
      ok: true,

      purchases:
        result.rows
    });
  }
);

/* =========================================================
LEGACY / FRONTEND COMPATIBILITY ROUTES
========================================================= */

/* ---------------------------------------------------------
POST /api/users
--------------------------------------------------------- */

app.post(
  "/api/users",
  requireAuth,
  async (req, res) => {
    try {
      const balance =
        await getBalance(
          req.member.id
        );

      const staking =
        await getStakingSummary(
          req.member.id
        );

      res.json({
        ok: true,

        user: {
          id:
            req.member.id,

          uid:
            req.piUser.uid,

          username:
            req.member.username,

          kycStatus:
            req.member.kyc_status,

          profileImage:
            req.member
              .profile_image || null
        },

        wallet: {
          walletStatus:
            req.wallet
              .wallet_status,

          walletAddress:
            req.wallet
              .wallet_address,

          isBlockchainWallet:
            false
        },

        /*
         * Added without changing the old wallet object.
         */
        piWalletAddress:
          req.piUser.walletAddress ||
          null,

        balance,

        availableBalance:
          balance,

        stakedBalance:
          staking.stakedPrincipal,

        pendingStakingRewards:
          staking.pendingRewards,

        network:
          "Pi Testnet",

        environment:
          "TESTNET",

        // Referral code of this Pioneer (same as username)
        referralCode:
          req.member.username ||
          req.piUser.username ||
          null
      });

    } catch (error) {
      console.error(
        "USERS COMPATIBILITY ERROR:",
        error
      );

      res
        .status(500)
        .json({
          ok: false,
          error:
            "Unable to load Pioneer account."
        });
    }
  }
);

/* ---------------------------------------------------------
GET /api/balance
--------------------------------------------------------- */

app.get(
  "/api/balance",
  requireAuth,
  async (req, res) => {
    try {
      const balance =
        await getBalance(
          req.member.id
        );

      const staking =
        await getStakingSummary(
          req.member.id
        );

      res.json({
        ok: true,

        balance,

        availableBalance:
          balance,

        stakedBalance:
          staking.stakedPrincipal,

        pendingStakingRewards:
          staking.pendingRewards,

        totalBalance:
          Number(
            (
              balance +
              staking.stakedPrincipal
            ).toFixed(8)
          ),

        symbol:
          "AMT",

        network:
          "Pi Testnet",

        walletAddress:
          req.wallet
            .wallet_address,

        piWalletAddress:
          req.piUser.walletAddress ||
          null
      });

    } catch (error) {
      console.error(
        "BALANCE COMPATIBILITY ERROR:",
        error
      );

      res
        .status(500)
        .json({
          ok: false,
          error:
            "Unable to load AMT balance."
        });
    }
  }
);

/* ---------------------------------------------------------
POST /api/ledger/send
--------------------------------------------------------- */

app.post(
  "/api/ledger/send",
  requireAuth,
  async (req, res) => {
    // Accept ledger address OR username (frontend sends recipient / username / toUsername)
    const recipientRaw = String(
      req.body?.recipientAddress ||
      req.body?.to ||
      req.body?.recipient ||
      req.body?.username ||
      req.body?.toUsername ||
      req.body?.toUser ||
      ""
    ).trim();

    const amount = validAmount(req.body?.amount);

    const memo = String(req.body?.memo || "")
      .trim()
      .slice(0, 160);

    if (!recipientRaw) {
      return res.status(400).json({
        ok: false,
        error: "Recipient username or AMT ledger address is required."
      });
    }

    if (amount === null) {
      return res.status(400).json({
        ok: false,
        error: "Invalid amount. Maximum 8 decimal places."
      });
    }

    try {
      const result = await performAmtTransfer(
        req.member,
        recipientRaw,
        amount,
        memo
      );

      res.json({
        ok: true,
        ...result,
        network: "Pi Testnet",
        walletType: "AMT_TESTNET_LEDGER"
      });
    } catch (error) {
      console.error("LEDGER SEND ERROR:", error);
      res.status(error.status || 500).json({
        ok: false,
        error: error.message || "AMT transfer failed.",
        ...(error.extra || {})
      });
    }
  }
);

// Alias used by some frontends
app.post("/api/wallet/send", requireAuth, async (req, res) => {
  req.body = {
    ...(req.body || {}),
    recipient: req.body?.recipient || req.body?.to || req.body?.username,
    amount: req.body?.amount
  };
  // Reuse handler logic via internal call pattern — simple redirect to same code path
  const recipientRaw = String(
    req.body?.recipient || req.body?.to || req.body?.username || ""
  ).trim();
  const amount = validAmount(req.body?.amount);
  if (!recipientRaw) {
    return res.status(400).json({ ok: false, error: "Recipient required." });
  }
  if (amount === null) {
    return res.status(400).json({ ok: false, error: "Invalid amount." });
  }
  try {
    const result = await performAmtTransfer(req.member, recipientRaw, amount, "");
    res.json({ ok: true, ...result, network: "Pi Testnet" });
  } catch (error) {
    res.status(error.status || 500).json({
      ok: false,
      error: error.message || "AMT transfer failed."
    });
  }
});


/* ---------------------------------------------------------
GET /api/referrals
--------------------------------------------------------- */

app.get(
  "/api/referrals",
  requireAuth,
  async (req, res) => {
    try {
      const result =
        await pool.query(
          `
          SELECT

            r.id,

            r.status,

            r.created_at,

            m.id AS member_id,

            m.username,

            m.pi_uid

          FROM referrals r

          JOIN members m
            ON m.id =
               r.referred_member_id

          WHERE
            r.referrer_member_id = $1

          ORDER BY
            r.created_at DESC
          `,
          [req.member.id]
        );

      res.json({
        ok: true,

        count:
          result.rows.length,

        referralCount:
          result.rows.length,

        referrals:
          result.rows
      });

    } catch (error) {
      console.error(
        "REFERRALS COMPATIBILITY ERROR:",
        error
      );

      res
        .status(500)
        .json({
          ok: false,
          error:
            "Unable to load referrals."
        });
    }
  }
);

/* ---------------------------------------------------------
POST /api/referrals/apply
--------------------------------------------------------- */

app.post(
  "/api/referrals/apply",
  requireAuth,
  async (req, res) => {
    const referralMemberId =
      Number(
        req.body?.referralMemberId ??
        req.body?.memberId
      );

    if (
      !Number.isInteger(
        referralMemberId
      )
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "Valid referralMemberId is required."
        });
    }

    if (
      referralMemberId ===
      Number(req.member.id)
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "You cannot refer yourself."
        });
    }

    const client =
      await pool.connect();

    try {
      await client.query(
        "BEGIN"
      );

      const referredMember =
        await client.query(
          `
          SELECT
            id,
            username,
            pi_uid
          FROM members
          WHERE id = $1
          LIMIT 1
          `,
          [referralMemberId]
        );

      if (
        !referredMember.rows.length
      ) {
        throw new HttpError(
          404,
          "Referral Pioneer was not found."
        );
      }

      const existing =
        await client.query(
          `
          SELECT
            id,
            referrer_member_id,
            referred_member_id,
            status
          FROM referrals
          WHERE
            referred_member_id = $1
          LIMIT 1
          FOR UPDATE
          `,
          [referralMemberId]
        );

      if (
        existing.rows.length
      ) {
        await client.query(
          "ROLLBACK"
        );

        return res
          .status(409)
          .json({
            ok: false,
            error:
              "This Pioneer already has a referrer."
          });
      }

      await client.query(
        `
        INSERT INTO referrals
          (
            referrer_member_id,
            referred_member_id,
            status
          )
        VALUES
          (
            $1,
            $2,
            'ACTIVE'
          )
        `,
        [
          req.member.id,
          referralMemberId
        ]
      );

      const addedToCircle =
        await addReferralToSecurityCircle(
          client,
          req.member.id,
          referralMemberId
        );

      await client.query(
        "COMMIT"
      );

      res.json({
        ok: true,

        applied:
          true,

        linked:
          true,

        referralMemberId,

        addedToSecurityCircle:
          addedToCircle
      });

    } catch (error) {
      try {
        await client.query(
          "ROLLBACK"
        );
      } catch {}

      console.error(
        "REFERRAL APPLY ERROR:",
        error
      );

      res
        .status(
          error.status || 500
        )
        .json({
          ok: false,

          error:
            error.message ||
            "Unable to apply referral."
        });

    } finally {
      client.release();
    }
  }
);

/* ---------------------------------------------------------
GET /api/security-circle
--------------------------------------------------------- */

app.get(
  "/api/security-circle",
  requireAuth,
  async (req, res) => {
    try {
      const result =
        await pool.query(
          `
          SELECT

            m.id,

            m.username,

            m.pi_uid,

            sc.status,

            sc.created_at,

            EXISTS (
              SELECT 1
              FROM mining_sessions ms
              WHERE
                ms.member_id = m.id
                AND ms.status = 'ACTIVE'
                AND NOW() < ms.ends_at
            ) AS mining

          FROM security_circle sc

          JOIN members m
            ON m.id =
               sc.member_id

          WHERE
            sc.owner_member_id = $1
            AND sc.status = 'ACTIVE'

          ORDER BY
            sc.created_at ASC
          `,
          [req.member.id]
        );

      res.json({
        ok: true,

        maxMembers:
          MAX_SECURITY_CIRCLE,

        count:
          result.rows.length,

        members:
          result.rows
      });

    } catch (error) {
      console.error(
        "SECURITY CIRCLE COMPATIBILITY ERROR:",
        error
      );

      res
        .status(500)
        .json({
          ok: false,
          error:
            "Unable to load Security Circle."
        });
    }
  }
);

/* ---------------------------------------------------------
POST /api/profile/image
--------------------------------------------------------- */

app.post(
  "/api/profile/image",
  requireAuth,
  async (req, res) => {
    try {
      const image =
        String(
          req.body?.image || ""
        ).trim();

      if (!image) {
        return res
          .status(400)
          .json({
            ok: false,
            error:
              "Profile image is required."
          });
      }

      if (
        !image.startsWith(
          "data:image/"
        )
      ) {
        return res
          .status(400)
          .json({
            ok: false,
            error:
              "Invalid image format."
          });
      }

      // Allow up to ~2.5MB base64 image
      if (
        image.length > 2500000
      ) {
        return res
          .status(413)
          .json({
            ok: false,
            error:
              "Profile image is too large. Maximum allowed is about 2MB."
          });
      }

      await pool.query(
        `
        UPDATE members
        SET
          profile_image = $1,
          updated_at = NOW()
        WHERE id = $2
        `,
        [
          image,
          req.member.id
        ]
      );

      res.json({
        ok: true,

        profileImage:
          image
      });

    } catch (error) {
      console.error(
        "PROFILE IMAGE ERROR:",
        error
      );

      res
        .status(500)
        .json({
          ok: false,
          error:
            "Unable to save profile image."
        });
    }
  }
);

/* ---------------------------------------------------------
DELETE /api/profile/image
--------------------------------------------------------- */

app.delete(
  "/api/profile/image",
  requireAuth,
  async (req, res) => {
    try {
      await pool.query(
        `
        UPDATE members
        SET
          profile_image = NULL,
          updated_at = NOW()
        WHERE id = $1
        `,
        [req.member.id]
      );

      res.json({
        ok: true,

        profileImage:
          null
      });

    } catch (error) {
      console.error(
        "DELETE PROFILE IMAGE ERROR:",
        error
      );

      res
        .status(500)
        .json({
          ok: false,
          error:
            "Unable to remove profile image."
        });
    }
  }
);

/* =========================================================
PETS — catalog, care, skills, food shop, feed-all, outpost war
========================================================= */

const PET_SKILLS = {
  Fire:    { name: "Blaze Strike", power: 18 },
  Water:   { name: "Tidal Wave", power: 16 },
  Earth:   { name: "Stone Guard", power: 14 },
  Nature:  { name: "Vine Bind", power: 15 },
  Ice:     { name: "Frost Bite", power: 17 },
  Wind:    { name: "Gale Slash", power: 15 },
  Thunder: { name: "Thunder Shock", power: 19 }
};

/* image = exact filename on GitHub root (bonene28.github.io) */
const PET_SHOP_DEFAULTS = [
  // —— Common (Test-π / AMT friendly) ——
  { slug: "aqua-pup", name: "Aqua Pup", element: "Water", rarity: "Common", price: 2, hp: 95, atk: 20, def: 16, spd: 18, image: "01_aqua_water_common_lv1.png" },
  { slug: "bolt-fox", name: "Bolt Fox", element: "Thunder", rarity: "Common", price: 2, hp: 88, atk: 26, def: 12, spd: 22, image: "01_bolt_thunder_common_lv1.png" },
  { slug: "breeze-bunny", name: "Breeze Bunny", element: "Wind", rarity: "Common", price: 2, hp: 85, atk: 18, def: 12, spd: 26, image: "01_breeze_wind_common_lv1.png" },
  { slug: "flame-fox", name: "Flame Fox", element: "Fire", rarity: "Common", price: 2, hp: 90, atk: 27, def: 12, spd: 18, image: "01_flame_fire_common_lv1.png" },
  { slug: "frosty-kit", name: "Frosty Kit", element: "Ice", rarity: "Common", price: 2, hp: 92, atk: 22, def: 14, spd: 18, image: "01_frosty_ice_common_lv1.png" },
  { slug: "leafy-pup", name: "Leafy Pup", element: "Nature", rarity: "Common", price: 2, hp: 96, atk: 18, def: 18, spd: 14, image: "01_leafy_nature_common_lv1.png" },
  { slug: "terra-pup", name: "Terra Pup", element: "Earth", rarity: "Common", price: 2, hp: 110, atk: 16, def: 24, spd: 12, image: "01_terra_earth_common_lv1.png" },
  { slug: "blaze-cub", name: "Blaze Cub", element: "Fire", rarity: "Common", price: 2, hp: 92, atk: 26, def: 13, spd: 17, image: "02_blaze_fire_common_lv1.png" },
  { slug: "boulder-pup", name: "Boulder Pup", element: "Earth", rarity: "Common", price: 2, hp: 112, atk: 17, def: 23, spd: 11, image: "02_boulder_earth_common_lv1.png" },
  { slug: "glacier-cub", name: "Glacier Cub", element: "Ice", rarity: "Common", price: 2, hp: 100, atk: 21, def: 16, spd: 15, image: "02_glacier_ice_common_lv1.png" },
  { slug: "marina-pup", name: "Marina Pup", element: "Water", rarity: "Common", price: 2, hp: 98, atk: 20, def: 17, spd: 16, image: "02_marina_water_common_lv1.png" },
  { slug: "sprout-kit", name: "Sprout Kit", element: "Nature", rarity: "Common", price: 2, hp: 94, atk: 19, def: 17, spd: 15, image: "02_sprout_nature_common_lv1.png" },
  { slug: "storm-cub", name: "Storm Cub", element: "Thunder", rarity: "Common", price: 2, hp: 90, atk: 27, def: 12, spd: 20, image: "02_storm_thunder_common_lv1.png" },
  { slug: "zephyr-kit", name: "Zephyr Kit", element: "Wind", rarity: "Common", price: 2, hp: 86, atk: 19, def: 12, spd: 27, image: "02_zephyr_wind_common_lv1.png" },
  { slug: "ember-pup", name: "Ember Pup", element: "Fire", rarity: "Common", price: 2, hp: 90, atk: 28, def: 12, spd: 18, image: "03_ember_fire_common_lv1.png" },
  { slug: "clayto-pup", name: "Clayto Pup", element: "Earth", rarity: "Common", price: 2, hp: 108, atk: 18, def: 22, spd: 12, image: "03_clayto_earth_common_lv1.png" },
  { slug: "bloom-kit", name: "Bloom Kit", element: "Nature", rarity: "Common", price: 2, hp: 95, atk: 20, def: 18, spd: 14, image: "03_bloom_nature_common_lv1.png" },
  { slug: "splash-cub", name: "Splash Cub", element: "Water", rarity: "Common", price: 2, hp: 97, atk: 21, def: 16, spd: 17, image: "03_splash_water_common_lv1.png" },
  { slug: "snowball-kit", name: "Snowball Kit", element: "Ice", rarity: "Common", price: 2, hp: 94, atk: 20, def: 15, spd: 18, image: "03_snowball_ice_common_lv1.png" },
  { slug: "zap-cub", name: "Zap Cub", element: "Thunder", rarity: "Common", price: 2, hp: 88, atk: 28, def: 11, spd: 22, image: "03_zap_thunder_common_lv1.png" },
  { slug: "skylar-kit", name: "Skylar Kit", element: "Wind", rarity: "Common", price: 2, hp: 87, atk: 20, def: 12, spd: 26, image: "03_skylar_wind_common_lv1.png" },
  // —— Rare ——
  { slug: "inferno-wolf", name: "Inferno Wolf", element: "Fire", rarity: "Rare", price: 5, hp: 115, atk: 34, def: 16, spd: 20, image: "04_inferno_fire_common_lv1.png" },
  { slug: "stonepaw", name: "Stonepaw", element: "Earth", rarity: "Rare", price: 5, hp: 125, atk: 22, def: 28, spd: 12, image: "04_stonepaw_earth_common_lv1.png" },
  { slug: "forest-wolf", name: "Forest Wolf", element: "Nature", rarity: "Rare", price: 5, hp: 110, atk: 26, def: 20, spd: 16, image: "04_forest_nature_common_lv1.png" },
  { slug: "bubble-pup", name: "Bubble Pup", element: "Water", rarity: "Rare", price: 5, hp: 112, atk: 24, def: 18, spd: 18, image: "04_bubble_water_common_lv1.png" },
  { slug: "blizzard-fox", name: "Blizzard Fox", element: "Ice", rarity: "Rare", price: 5, hp: 108, atk: 28, def: 16, spd: 20, image: "04_blizzard_ice_common_lv1.png" },
  { slug: "razor-lynx", name: "Razor Lynx", element: "Thunder", rarity: "Rare", price: 5, hp: 100, atk: 32, def: 14, spd: 24, image: "04_razor_thunder_common_lv1.png" },
  { slug: "gale-fox", name: "Gale Fox", element: "Wind", rarity: "Rare", price: 5, hp: 98, atk: 26, def: 14, spd: 30, image: "04_gale_wind_common_lv1.png" },
  { slug: "phoenix-chick", name: "Phoenix Chick", element: "Fire", rarity: "Rare", price: 6, hp: 118, atk: 36, def: 15, spd: 22, image: "05_phoenix_fire_common_lv1.png" },
  { slug: "tide-cub", name: "Tide Cub", element: "Water", rarity: "Rare", price: 5, hp: 114, atk: 25, def: 18, spd: 17, image: "05_tide_water_common_lv1.png" },
  { slug: "verdant-kit", name: "Verdant Kit", element: "Nature", rarity: "Rare", price: 5, hp: 112, atk: 24, def: 20, spd: 15, image: "05_verdant_nature_common_lv1.png" },
  { slug: "granite-bear", name: "Granite Bear", element: "Earth", rarity: "Rare", price: 6, hp: 130, atk: 24, def: 30, spd: 10, image: "05_granite_earth_common_lv1.png" },
  { slug: "iceberg-bear", name: "Iceberg Bear", element: "Ice", rarity: "Rare", price: 6, hp: 122, atk: 26, def: 22, spd: 12, image: "05_iceberg_ice_common_lv1.png" },
  { slug: "thunderpaw", name: "Thunderpaw", element: "Thunder", rarity: "Rare", price: 6, hp: 108, atk: 34, def: 15, spd: 22, image: "05_thunderpaw_thunder_common_lv1.png" },
  { slug: "cloud-hare", name: "Cloud Hare", element: "Wind", rarity: "Rare", price: 5, hp: 100, atk: 24, def: 14, spd: 32, image: "05_cloud_wind_common_lv1.png" },
  // —— Epic ——
  { slug: "cinder-fox", name: "Cinder Fox", element: "Fire", rarity: "Epic", price: 12, hp: 130, atk: 40, def: 18, spd: 24, image: "06_cinder_fire_common_lv1.png" },
  { slug: "coral-cat", name: "Coral Cat", element: "Water", rarity: "Epic", price: 12, hp: 128, atk: 32, def: 22, spd: 20, image: "06_coral_water_common_lv1.png" },
  { slug: "moss-kit", name: "Moss Kit", element: "Nature", rarity: "Epic", price: 12, hp: 126, atk: 30, def: 24, spd: 16, image: "06_moss_nature_common_lv1.png" },
  { slug: "muddo-pup", name: "Muddo Pup", element: "Earth", rarity: "Epic", price: 12, hp: 140, atk: 28, def: 32, spd: 12, image: "06_muddo_earth_common_lv1.png" },
  { slug: "chill-fox", name: "Chill Fox", element: "Ice", rarity: "Epic", price: 12, hp: 124, atk: 34, def: 20, spd: 22, image: "06_chill_ice_common_lv1.png" },
  { slug: "volt-lynx", name: "Volt Lynx", element: "Thunder", rarity: "Epic", price: 12, hp: 120, atk: 42, def: 16, spd: 26, image: "06_volt_thunder_common_lv1.png" },
  { slug: "aero-hawk", name: "Aero Hawk", element: "Wind", rarity: "Epic", price: 12, hp: 118, atk: 34, def: 16, spd: 34, image: "06_aero_wind_common_lv1.png" },
  { slug: "spark-drake", name: "Spark Drake", element: "Fire", rarity: "Epic", price: 15, hp: 135, atk: 42, def: 18, spd: 22, image: "07_spark_fire_common_lv1.png" },
  { slug: "nereid", name: "Nereid", element: "Water", rarity: "Epic", price: 15, hp: 132, atk: 34, def: 22, spd: 20, image: "07_nereid_water_common_lv1.png" },
  { slug: "willow", name: "Willow", element: "Nature", rarity: "Epic", price: 15, hp: 130, atk: 32, def: 26, spd: 16, image: "07_willow_nature_common_lv1.png" },
  { slug: "stonix", name: "Stonix", element: "Earth", rarity: "Epic", price: 15, hp: 145, atk: 30, def: 34, spd: 12, image: "07_stonix_earth_common_lv1.png" },
  { slug: "crystal-ice", name: "Crystal Ice", element: "Ice", rarity: "Epic", price: 15, hp: 128, atk: 36, def: 22, spd: 20, image: "07_crystal_ice_common_lv1.png" },
  { slug: "flash-thunder", name: "Flash Thunder", element: "Thunder", rarity: "Epic", price: 15, hp: 122, atk: 44, def: 16, spd: 28, image: "07_flash_thunder_common_lv1.png" },
  { slug: "whisper-wind", name: "Whisper Wind", element: "Wind", rarity: "Epic", price: 15, hp: 120, atk: 34, def: 16, spd: 36, image: "07_whisper_wind_common_lv1.png" },
  // —— Legendary ——
  { slug: "magma-bear", name: "Magma Bear", element: "Fire", rarity: "Legendary", price: 40, hp: 160, atk: 50, def: 28, spd: 18, image: "08_magma_fire_common_lv1.png" },
  { slug: "oceanix", name: "Oceanix", element: "Water", rarity: "Legendary", price: 40, hp: 155, atk: 42, def: 30, spd: 20, image: "08_oceanix_water_common_lv1.png" },
  { slug: "vine-serpent", name: "Vine Serpent", element: "Nature", rarity: "Legendary", price: 40, hp: 150, atk: 40, def: 32, spd: 18, image: "08_vine_nature_common_lv1.png" },
  { slug: "earthen-golem", name: "Earthen Golem", element: "Earth", rarity: "Legendary", price: 40, hp: 175, atk: 38, def: 40, spd: 10, image: "08_earthen_earth_common_lv1.png" },
  { slug: "polar-king", name: "Polar King", element: "Ice", rarity: "Legendary", price: 40, hp: 158, atk: 44, def: 28, spd: 16, image: "08_polar_ice_common_lv1.png" },
  { slug: "surge-titan", name: "Surge Titan", element: "Thunder", rarity: "Legendary", price: 40, hp: 148, atk: 52, def: 24, spd: 26, image: "08_surge_thunder_common_lv1.png" },
  { slug: "tornado-drake", name: "Tornado Drake", element: "Wind", rarity: "Legendary", price: 40, hp: 145, atk: 46, def: 22, spd: 38, image: "08_tornado_wind_common_lv1.png" },
  { slug: "lava-drake", name: "Lava Drake", element: "Fire", rarity: "Legendary", price: 45, hp: 165, atk: 54, def: 26, spd: 20, image: "09_lava_fire_common_lv1.png" },
  { slug: "wave-leviathan", name: "Wave Leviathan", element: "Water", rarity: "Legendary", price: 45, hp: 162, atk: 44, def: 30, spd: 18, image: "09_wave_water_common_lv1.png" },
  { slug: "thorn-hydra", name: "Thorn Hydra", element: "Nature", rarity: "Legendary", price: 45, hp: 158, atk: 42, def: 34, spd: 16, image: "09_thorn_nature_common_lv1.png" },
  { slug: "golem-titan", name: "Golem Titan", element: "Earth", rarity: "Legendary", price: 45, hp: 180, atk: 40, def: 42, spd: 10, image: "09_golem_earth_common_lv1.png" },
  { slug: "frostbite", name: "Frostbite", element: "Ice", rarity: "Legendary", price: 45, hp: 155, atk: 48, def: 26, spd: 20, image: "09_frostbite_ice_common_lv1.png" },
  { slug: "flux-storm", name: "Flux Storm", element: "Thunder", rarity: "Legendary", price: 45, hp: 150, atk: 56, def: 22, spd: 28, image: "09_flux_thunder_common_lv1.png" },
  { slug: "cyclone", name: "Cyclone", element: "Wind", rarity: "Legendary", price: 45, hp: 148, atk: 48, def: 22, spd: 40, image: "09_cyclone_wind_common_lv1.png" },
  // —— Mythic ——
  { slug: "ash-phoenix", name: "Ash Phoenix", element: "Fire", rarity: "Mythic", price: 100, hp: 200, atk: 65, def: 30, spd: 28, image: "10_ash_fire_common_lv1.png" },
  { slug: "ripple-god", name: "Ripple God", element: "Water", rarity: "Mythic", price: 100, hp: 195, atk: 55, def: 35, spd: 24, image: "10_ripple_water_common_lv1.png" },
  { slug: "flora-mother", name: "Flora Mother", element: "Nature", rarity: "Mythic", price: 100, hp: 190, atk: 52, def: 38, spd: 20, image: "10_flora_nature_common_lv1.png" },
  { slug: "pebble-titan", name: "Pebble Titan", element: "Earth", rarity: "Mythic", price: 100, hp: 220, atk: 50, def: 48, spd: 12, image: "10_pebble_earth_common_lv1.png" },
  { slug: "shard-god", name: "Shard God", element: "Ice", rarity: "Mythic", price: 100, hp: 190, atk: 58, def: 32, spd: 24, image: "10_shard_ice_common_lv1.png" },
  { slug: "tempest-zeus", name: "Tempest Zeus", element: "Thunder", rarity: "Mythic", price: 100, hp: 185, atk: 68, def: 28, spd: 32, image: "10_tempest_thunder_common_lv1.png" },
  { slug: "nimbus-king", name: "Nimbus King", element: "Wind", rarity: "Mythic", price: 100, hp: 180, atk: 58, def: 26, spd: 45, image: "10_nimbus_wind_common_lv1.png" }
];

const FOOD_SHOP = {
  food: { key: "food", name: "Pet Food", price: 0.15, hunger: 35, happiness: 5 },
  water: { key: "water", name: "Fresh Water", price: 0.10, hunger: 15, happiness: 8 },
  premium_meal: { key: "premium_meal", name: "Premium Meal", price: 0.50, hunger: 70, happiness: 20 }
};

function skillForElement(element) {
  return PET_SKILLS[element] || { name: "Basic Strike", power: 10 };
}

function numOr(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function applyHungerDecay(pet) {
  const base = numOr(pet.hunger, 100);
  const last = new Date(pet.last_fed_at || pet.created_at || Date.now()).getTime();
  const hours = Math.max(0, (Date.now() - last) / (1000 * 60 * 60));
  const decay = Math.floor(hours * 3); // ~3 hunger per hour
  const hunger = Math.max(0, Math.min(100, base - decay));
  return { ...pet, hunger };
}

function serializePet(row) {
  const p = applyHungerDecay(row || {});
  return {
    id: Number(p.id),
    name: p.name || "Pet",
    element: p.element || "Earth",
    rarity: p.rarity || "Common",
    level: numOr(p.level, 1),
    xp: numOr(p.xp, 0),
    hp: numOr(p.hp, 100),
    atk: numOr(p.atk, 20),
    def: numOr(p.def, 15),
    spd: numOr(p.spd, 15),
    energy: numOr(p.energy, 100),
    happiness: numOr(p.happiness, 100),
    hunger: numOr(p.hunger, 100),
    skill: {
      name: p.skill_name || "Basic Strike",
      power: numOr(p.skill_power, 10),
      level: numOr(p.skill_level, 1)
    },
    skill_name: p.skill_name || "Basic Strike",
    skill_power: numOr(p.skill_power, 10),
    skill_level: numOr(p.skill_level, 1),
    image: p.image || "",
    is_listed: !!p.is_listed,
    last_fed_at: p.last_fed_at || null,
    created_at: p.created_at || null
  };
}

async function ensurePetCatalog() {
  for (const p of PET_SHOP_DEFAULTS) {
    const sk = skillForElement(p.element);
    await pool.query(
      `
      INSERT INTO pet_catalog
        (slug, name, element, rarity, base_hp, base_atk, base_def, base_spd, price_amt, skill_name, skill_power, image)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      ON CONFLICT (slug) DO UPDATE SET
        name = EXCLUDED.name,
        element = EXCLUDED.element,
        rarity = EXCLUDED.rarity,
        base_hp = EXCLUDED.base_hp,
        base_atk = EXCLUDED.base_atk,
        base_def = EXCLUDED.base_def,
        base_spd = EXCLUDED.base_spd,
        price_amt = EXCLUDED.price_amt,
        skill_name = EXCLUDED.skill_name,
        skill_power = EXCLUDED.skill_power,
        image = EXCLUDED.image
      `,
      [p.slug, p.name, p.element, p.rarity, p.hp, p.atk, p.def, p.spd, p.price, sk.name, sk.power, p.image || ""]
    );
  }
}

async function ensurePetInventory(memberId, db = pool) {
  await db.query(
    `
    INSERT INTO pet_inventory (member_id, food, water, premium_meal)
    VALUES ($1, 0, 0, 0)
    ON CONFLICT (member_id) DO NOTHING
    `,
    [memberId]
  );
  const r = await db.query(`SELECT * FROM pet_inventory WHERE member_id = $1`, [memberId]);
  return r.rows[0];
}

async function loadOwnedPet(memberId, ownedPetId, db = pool) {
  const r = await db.query(
    `SELECT * FROM owned_pets WHERE id = $1 AND member_id = $2 LIMIT 1`,
    [ownedPetId, memberId]
  );
  return r.rows[0] || null;
}

function petPower(pet) {
  return Number(pet.hp) + Number(pet.atk) * 2 + Number(pet.def) + Number(pet.spd) + Number(pet.skill_power || 0) * Number(pet.skill_level || 1);
}

// Seed catalog on boot (called from startServer path via init)
async function seedPetsIfNeeded() {
  try {
    await ensurePetCatalog();
  } catch (e) {
    console.error("PET CATALOG SEED ERROR:", e.message);
  }
}

/* Shop catalog */
app.get("/api/pets", requireAuth, async (req, res) => {
  try {
    await ensurePetCatalog();
    const r = await pool.query(
      `SELECT * FROM pet_catalog WHERE active = TRUE ORDER BY price_amt ASC, id ASC`
    );
    res.json({
      ok: true,
      pets: r.rows.map((c) => ({
        id: Number(c.id),
        slug: c.slug,
        pet_id: c.slug,
        name: c.name,
        element: c.element,
        rarity: c.rarity,
        hp: c.base_hp,
        atk: c.base_atk,
        def: c.base_def,
        spd: c.base_spd,
        price: Number(c.price_amt),
        price_amt: Number(c.price_amt),
        priceAmt: Number(c.price_amt),
        pricePi: petPriceInTestPi(c.rarity),
        image: c.image || "",
        imageUrl: c.image || "",
        skill: { name: c.skill_name, power: c.skill_power }
      }))
    });
  } catch (e) {
    console.error("PETS SHOP ERROR:", e);
    res.status(500).json({ ok: false, error: e.message || "Unable to load pets." });
  }
});

/* Owned pets */
app.get("/api/pets/owned", requireAuth, async (req, res) => {
  try {
    // Ensure columns exist (safe if already migrated)
    try {
      await migratePetsSchema();
    } catch (mErr) {
      console.error("OWNED migrate:", mErr.message || mErr);
    }

    // Auto-recover missing pets from completed Test-π payments (never fails the list)
    try {
      const missing = await pool.query(
        `
        SELECT mp.*
        FROM marketplace_payments mp
        WHERE mp.member_id = $1
          AND mp.product_id LIKE 'pet-%'
          AND mp.status IN ('COMPLETED', 'APPROVED')
          AND NOT EXISTS (
            SELECT 1 FROM marketplace_purchases pr
            WHERE pr.payment_id = mp.id AND pr.member_id = $1
          )
        ORDER BY mp.id ASC
        LIMIT 10
        `,
        [req.member.id]
      );

      for (const payment of missing.rows) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          if (payment.status !== "COMPLETED") {
            await client.query(
              `UPDATE marketplace_payments SET status = 'COMPLETED', completed_at = COALESCE(completed_at, NOW()) WHERE id = $1`,
              [payment.id]
            );
          }
          await deliverPetFromPayment(client, req.member.id, payment, null);
          await client.query("COMMIT");
        } catch (err) {
          try {
            await client.query("ROLLBACK");
          } catch (_) {}
          console.error("AUTO-RECOVER PET:", err.message || err);
        } finally {
          client.release();
        }
      }
    } catch (recErr) {
      console.error("AUTO-RECOVER SCAN:", recErr.message || recErr);
    }

    // is_listed may not exist on very old tables — fallback query
    let r;
    try {
      r = await pool.query(
        `SELECT * FROM owned_pets WHERE member_id = $1 AND COALESCE(is_listed, FALSE) = FALSE ORDER BY id DESC`,
        [req.member.id]
      );
    } catch (qErr) {
      console.error("OWNED query fallback:", qErr.message || qErr);
      r = await pool.query(
        `SELECT * FROM owned_pets WHERE member_id = $1 ORDER BY id DESC`,
        [req.member.id]
      );
    }

    const pets = [];
    for (const row of r.rows) {
      const s = serializePet(row);
      // Best-effort hunger persist — ignore if column still missing
      try {
        if (row.hunger != null && s.hunger !== Number(row.hunger)) {
          await pool.query(`UPDATE owned_pets SET hunger = $1 WHERE id = $2`, [s.hunger, row.id]);
        }
      } catch (_) {}
      pets.push(s);
    }
    res.json({ ok: true, pets });
  } catch (e) {
    console.error("OWNED PETS ERROR:", e);
    res.status(500).json({ ok: false, error: e.message || "Unable to load owned pets." });
  }
});

/* Buy from shop */
app.post("/api/pets/buy", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await ensurePetCatalog();
    const catalogId = Number(req.body?.catalogId ?? req.body?.petId ?? req.body?.id);
    if (!Number.isInteger(catalogId)) {
      return res.status(400).json({ ok: false, error: "Valid pet id is required." });
    }

    await client.query("BEGIN");
    const cat = await client.query(`SELECT * FROM pet_catalog WHERE id = $1 AND active = TRUE`, [catalogId]);
    if (!cat.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Pet not found in shop." });
    }
    const c = cat.rows[0];
    const price = Number(c.price_amt);
    const bal = await getBalance(req.member.id, client);
    if (bal < price) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        ok: false,
        error: `Not enough AMT. Need ${price} AMT, you have ${bal} AMT.`,
        required: price,
        balance: bal
      });
    }

    const ref = makeReference("AMT-PET-BUY");
    await client.query(
      `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'PET_PURCHASE',$3)`,
      [req.member.id, -price, ref]
    );

    const petRow = await insertOwnedPetRow(client, req.member.id, c);

    await client.query("COMMIT");
    const newBal = await getBalance(req.member.id);
    res.json({
      ok: true,
      purchased: true,
      paid: price,
      pet: serializePet(petRow),
      balance: newBal,
      message: `Purchased ${c.name} for ${price} AMT`
    });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("PET BUY ERROR:", e);
    res.status(500).json({ ok: false, error: e.message || "Buy failed." });
  } finally {
    client.release();
  }
});

/** Test-Pi price by rarity */
function petPriceInTestPi(rarity) {
  const r = String(rarity || "Common").toLowerCase();
  if (r.includes("epic") || r.includes("legend")) return 0.5;
  if (r.includes("rare")) return 0.25;
  return 0.1;
}

/* Buy pet with Test-Pi — approve */
app.post("/api/pets/payment/approve", requireAuth, async (req, res) => {
  try {
    const paymentId = String(req.body?.paymentId || "").trim();
    const catalogId = Number(req.body?.catalogId ?? req.body?.petId);
    const amount = Number(req.body?.amount);
    const productId = String(req.body?.productId || `pet-${catalogId}`).trim();

    if (!paymentId) {
      return res.status(400).json({ ok: false, error: "Payment ID is required." });
    }
    if (!Number.isInteger(catalogId)) {
      return res.status(400).json({ ok: false, error: "Valid catalogId is required." });
    }

    await ensurePetCatalog();
    const cat = await pool.query(
      `SELECT * FROM pet_catalog WHERE id = $1 AND active = TRUE`,
      [catalogId]
    );
    if (!cat.rows.length) {
      return res.status(404).json({ ok: false, error: "Pet not found in shop." });
    }

    const expected = petPriceInTestPi(cat.rows[0].rarity);
    if (!Number.isFinite(amount) || Math.abs(amount - expected) > 0.0001) {
      return res.status(400).json({
        ok: false,
        error: `Invalid Test-π price. Expected ${expected} π`
      });
    }

    const payment = await piPaymentRequest(
      `/v2/payments/${encodeURIComponent(paymentId)}`,
      "GET"
    );

    if (Math.abs(Number(payment.amount) - expected) > 0.0001) {
      return res.status(400).json({
        ok: false,
        error: "Payment amount does not match pet Test-π price."
      });
    }

    await piPaymentRequest(
      `/v2/payments/${encodeURIComponent(paymentId)}/approve`,
      "POST"
    );

    await pool.query(
      `
      INSERT INTO marketplace_payments
        (pi_payment_id, member_id, product_id, amount, status)
      VALUES ($1, $2, $3, $4, 'APPROVED')
      ON CONFLICT (pi_payment_id)
      DO UPDATE SET status = 'APPROVED'
      `,
      [paymentId, req.member.id, productId, expected]
    );

    res.json({ ok: true, approved: true, paymentId, catalogId, amount: expected });
  } catch (error) {
    console.error("PET PI APPROVE ERROR:", error);
    res.status(error.status || 500).json({
      ok: false,
      error: error.message || "Unable to approve pet payment."
    });
  }
});

/** Deliver owned pet from a marketplace payment row (idempotent via purchases table) */
async function insertOwnedPetRow(client, memberId, c) {
  const sk = skillForElement(c && c.element);
  const petId = Number(c && c.id) || 1;
  const catalogId = Number(c && c.id) || null;
  const name = (c && c.name) || "Mystery Pet";
  const element = (c && c.element) || "Earth";
  const rarity = (c && c.rarity) || "Common";
  // NEVER null — catalog rows sometimes lack base_* columns
  const hp = Number(c && c.base_hp) || 100;
  const atk = Number(c && c.base_atk) || 20;
  const def = Number(c && c.base_def) || 15;
  const spd = Number(c && c.base_spd) || 15;
  const skillName = (c && c.skill_name) || sk.name || "Basic Strike";
  const skillPower = Number(c && c.skill_power) || sk.power || 10;
  const image = (c && c.image) || "";

  const attempts = [
    {
      label: "full+legacy",
      sql: `INSERT INTO owned_pets
        (member_id, pet_id, catalog_id, name, element, rarity, type, hp, atk, def, spd, skill_name, skill_power, ability, power, image, hunger, energy, happiness, level, xp, skill_level)
        VALUES ($1,$2,$3,$4,$5,$6,$5,$7,$8,$9,$10,$11,$12,$11,$12,$13,100,100,100,1,0,1)
        RETURNING *`,
      params: [memberId, petId, catalogId, name, element, rarity, hp, atk, def, spd, skillName, skillPower, image]
    },
    {
      label: "full+pet_id",
      sql: `INSERT INTO owned_pets
        (member_id, pet_id, catalog_id, name, element, rarity, hp, atk, def, spd, skill_name, skill_power, ability, image, hunger, energy, happiness, level, xp, skill_level)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$11,$13,100,100,100,1,0,1)
        RETURNING *`,
      params: [memberId, petId, catalogId, name, element, rarity, hp, atk, def, spd, skillName, skillPower, image]
    },
    {
      label: "full",
      sql: `INSERT INTO owned_pets
        (member_id, catalog_id, name, element, rarity, hp, atk, def, spd, skill_name, skill_power, ability, image, hunger, energy, happiness, level, xp)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$10,$12,100,100,100,1,0)
        RETURNING *`,
      params: [memberId, catalogId, name, element, rarity, hp, atk, def, spd, skillName, skillPower, image]
    },
    {
      label: "stats+ability+pet_id",
      sql: `INSERT INTO owned_pets
        (member_id, pet_id, catalog_id, name, element, rarity, hp, atk, def, spd, ability, power, hunger, energy, happiness)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,100,100,100)
        RETURNING *`,
      params: [memberId, petId, catalogId, name, element, rarity, hp, atk, def, spd, skillName, skillPower]
    },
    {
      label: "stats+ability",
      sql: `INSERT INTO owned_pets
        (member_id, name, element, rarity, hp, atk, def, spd, ability, hunger, energy, happiness)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,100,100,100)
        RETURNING *`,
      params: [memberId, name, element, rarity, hp, atk, def, spd, skillName]
    },
    {
      label: "minimal+pet_id",
      sql: `INSERT INTO owned_pets
        (member_id, pet_id, name, element, rarity, hp, atk, def, spd, ability)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        RETURNING *`,
      params: [memberId, petId, name, element, rarity, hp, atk, def, spd, skillName]
    },
    {
      label: "minimal",
      sql: `INSERT INTO owned_pets
        (member_id, name, element, rarity, hp, atk, def, spd, ability)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        RETURNING *`,
      params: [memberId, name, element, rarity, hp, atk, def, spd, skillName]
    }
  ];

  let lastErr = null;
  for (let i = 0; i < attempts.length; i++) {
    const a = attempts[i];
    const sp = "sp_ins_" + i;
    try {
      await client.query("SAVEPOINT " + sp);
      const ins = await client.query(a.sql, a.params);
      await client.query("RELEASE SAVEPOINT " + sp);
      return ins.rows[0];
    } catch (e) {
      lastErr = e;
      console.error("insertOwnedPet", a.label, "failed:", e.message);
      try {
        await client.query("ROLLBACK TO SAVEPOINT " + sp);
      } catch (_) {}
    }
  }

  throw lastErr || new Error("Could not insert owned pet");
}

async function deliverPetFromPayment(client, memberId, payment, catalogIdHint) {
  // Already delivered?
  const existing = await client.query(
    `
    SELECT id FROM marketplace_purchases
    WHERE payment_id = $1 AND member_id = $2
    LIMIT 1
    `,
    [payment.id, memberId]
  );

  let resolvedCatalogId = Number(catalogIdHint);
  if (!Number.isInteger(resolvedCatalogId) || resolvedCatalogId <= 0) {
    const m = String(payment.product_id || "").match(/^pet-(\d+)$/i);
    if (m) resolvedCatalogId = Number(m[1]);
  }

  if (!Number.isInteger(resolvedCatalogId) || resolvedCatalogId <= 0) {
    throw new HttpError(400, "Cannot resolve pet catalog id from payment.");
  }

  const cat = await client.query(
    `SELECT * FROM pet_catalog WHERE id = $1`,
    [resolvedCatalogId]
  );
  if (!cat.rows.length) {
    throw new HttpError(404, "Pet not found in shop (catalog #" + resolvedCatalogId + ").");
  }

  const c = cat.rows[0];

  // If purchase already recorded, try to return an owned pet with same catalog
  if (existing.rows.length) {
    const owned = await client.query(
      `
      SELECT * FROM owned_pets
      WHERE member_id = $1 AND catalog_id = $2
      ORDER BY id DESC
      LIMIT 1
      `,
      [memberId, c.id]
    );
    if (owned.rows.length) {
      return { pet: owned.rows[0], alreadyDelivered: true, catalog: c };
    }
    // Purchase row exists but pet missing — fall through and create pet
  }

  const petRow = await insertOwnedPetRow(client, memberId, c);

  await client.query(
    `
    INSERT INTO marketplace_purchases (payment_id, member_id, product_id)
    VALUES ($1, $2, $3)
    ON CONFLICT DO NOTHING
    `,
    [payment.id, memberId, payment.product_id]
  );

  return { pet: petRow, alreadyDelivered: false, catalog: c };
}

/* Buy pet with Test-Pi — complete + deliver pet */
app.post("/api/pets/payment/complete", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const paymentId = String(req.body?.paymentId || "").trim();
    const catalogId = Number(req.body?.catalogId ?? req.body?.petId);

    if (!paymentId) {
      return res.status(400).json({ ok: false, error: "Payment ID is required." });
    }

    await client.query("BEGIN");

    const paymentResult = await client.query(
      `
      SELECT * FROM marketplace_payments
      WHERE pi_payment_id = $1
      LIMIT 1
      FOR UPDATE
      `,
      [paymentId]
    );

    if (!paymentResult.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Pet payment not found. Approve first." });
    }

    const payment = paymentResult.rows[0];

    if (Number(payment.member_id) !== Number(req.member.id)) {
      await client.query("ROLLBACK");
      return res.status(403).json({ ok: false, error: "Payment does not belong to this Pioneer." });
    }

    // Mark completed with Pi (ignore if already completed on Pi side)
    if (payment.status !== "COMPLETED") {
      try {
        await piPaymentRequest(
          `/v2/payments/${encodeURIComponent(paymentId)}/complete`,
          "POST",
          req.body?.txid ? { txid: req.body.txid } : null
        );
      } catch (piErr) {
        console.error("PET PI complete API:", piErr.message || piErr);
        // continue — still deliver pet if payment is ours
      }

      await client.query(
        `
        UPDATE marketplace_payments
        SET status = 'COMPLETED', completed_at = NOW()
        WHERE id = $1
        `,
        [payment.id]
      );
    }

    // ALWAYS deliver pet (even if payment was already COMPLETED without pet)
    const delivered = await deliverPetFromPayment(
      client,
      req.member.id,
      payment,
      catalogId
    );

    await client.query("COMMIT");

    res.json({
      ok: true,
      completed: true,
      purchased: true,
      alreadyDelivered: !!delivered.alreadyDelivered,
      paymentId,
      pet: serializePet(delivered.pet),
      message: delivered.alreadyDelivered
        ? `${delivered.catalog.name} already in My Pets`
        : `Purchased ${delivered.catalog.name} with Test-π!`
    });
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("PET PI COMPLETE ERROR:", error);
    res.status(error.status || 500).json({
      ok: false,
      error: error.message || "Unable to complete pet payment."
    });
  } finally {
    client.release();
  }
});

/* Recover pets for completed Test-π payments that never delivered */
app.post("/api/pets/payment/recover", requireAuth, async (req, res) => {
  try {
    try {
      await migratePetsSchema();
    } catch (mErr) {
      console.error("Recover migrate:", mErr.message || mErr);
    }

    // Find missing pet payments (no outer transaction — each pet is its own TX)
    const payments = await pool.query(
      `
      SELECT mp.*
      FROM marketplace_payments mp
      WHERE mp.member_id = $1
        AND (
          mp.product_id LIKE 'pet-%'
          OR mp.product_id ILIKE '%pet%'
        )
        AND mp.status IN ('COMPLETED', 'APPROVED')
        AND NOT EXISTS (
          SELECT 1 FROM marketplace_purchases pr
          WHERE pr.payment_id = mp.id AND pr.member_id = $1
        )
      ORDER BY mp.id ASC
      LIMIT 20
      `,
      [req.member.id]
    );

    const deliveredPets = [];
    const errors = [];

    for (const payment of payments.rows) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        if (payment.status !== "COMPLETED") {
          try {
            await piPaymentRequest(
              `/v2/payments/${encodeURIComponent(payment.pi_payment_id)}/complete`,
              "POST"
            );
          } catch (e) {
            console.error("Recover Pi complete:", e.message || e);
          }
          await client.query(
            `UPDATE marketplace_payments SET status = 'COMPLETED', completed_at = COALESCE(completed_at, NOW()) WHERE id = $1`,
            [payment.id]
          );
          payment.status = "COMPLETED";
        }

        const d = await deliverPetFromPayment(client, req.member.id, payment, null);
        await client.query("COMMIT");
        if (d && d.pet) deliveredPets.push(serializePet(d.pet));
      } catch (e) {
        try {
          await client.query("ROLLBACK");
        } catch (_) {}
        console.error("Recover deliver:", e.message || e);
        errors.push(e.message || String(e));
      } finally {
        client.release();
      }
    }

    res.json({
      ok: true,
      recovered: deliveredPets.length,
      pets: deliveredPets,
      scanned: payments.rows.length,
      errors: errors.slice(0, 3),
      message:
        deliveredPets.length > 0
          ? `Recovered ${deliveredPets.length} pet(s) into My Pets`
          : payments.rows.length === 0
            ? "No unpaid pet deliveries found for your account"
            : "Found payments but could not deliver: " + (errors[0] || "unknown")
    });
  } catch (error) {
    console.error("PET RECOVER ERROR:", error);
    res.status(500).json({ ok: false, error: error.message || "Recover failed." });
  }
});

/* Care: feed / play (AMT cost) */
app.post("/api/pets/care", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const ownedPetId = Number(req.body?.ownedPetId);
    const action = String(req.body?.action || "feed").toLowerCase();
    if (!Number.isInteger(ownedPetId)) {
      return res.status(400).json({ ok: false, error: "ownedPetId required." });
    }

    const cost = action === "play" ? 0.1 : 0.2;
    await client.query("BEGIN");
    const pet = await loadOwnedPet(req.member.id, ownedPetId, client);
    if (!pet) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Pet not found." });
    }

    const bal = await getBalance(req.member.id, client);
    if (bal < cost) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Not enough AMT." });
    }

    const ref = makeReference("AMT-PET-CARE");
    await client.query(
      `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'PET_CARE',$3)`,
      [req.member.id, -cost, ref]
    );

    let hunger = Number(applyHungerDecay(pet).hunger);
    let happiness = Number(pet.happiness);
    let energy = Number(pet.energy);

    if (action === "play") {
      happiness = Math.min(100, happiness + 15);
      energy = Math.min(100, energy + 10);
    } else {
      hunger = Math.min(100, hunger + 40);
      happiness = Math.min(100, happiness + 8);
    }

    const upd = await client.query(
      `
      UPDATE owned_pets SET
        hunger = $1,
        happiness = $2,
        energy = $3,
        last_fed_at = CASE WHEN $4 = 'feed' THEN NOW() ELSE last_fed_at END,
        last_care_at = NOW()
      WHERE id = $5
      RETURNING *
      `,
      [hunger, happiness, energy, action === "play" ? "play" : "feed", ownedPetId]
    );

    await client.query("COMMIT");
    res.json({ ok: true, pet: serializePet(upd.rows[0]), balance: await getBalance(req.member.id) });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("PET CARE ERROR:", e);
    res.status(500).json({ ok: false, error: e.message || "Care failed." });
  } finally {
    client.release();
  }
});

/* Train stat */
app.post("/api/pets/train", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const ownedPetId = Number(req.body?.ownedPetId);
    const stat = String(req.body?.stat || "atk").toLowerCase();
    if (!Number.isInteger(ownedPetId)) {
      return res.status(400).json({ ok: false, error: "ownedPetId required." });
    }
    const cost = 0.5;
    await client.query("BEGIN");
    const pet = await loadOwnedPet(req.member.id, ownedPetId, client);
    if (!pet) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Pet not found." });
    }
    if (Number(pet.energy) < 10) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Pet too tired. Restore energy first." });
    }
    const bal = await getBalance(req.member.id, client);
    if (bal < cost) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Not enough AMT." });
    }

    await client.query(
      `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'PET_TRAIN',$3)`,
      [req.member.id, -cost, makeReference("AMT-PET-TRAIN")]
    );

    const gain = 2 + Math.floor(Math.random() * 3);
    const col = ["hp", "atk", "def", "spd"].includes(stat) ? stat : "atk";
    let level = Number(pet.level);
    let xp = Number(pet.xp) + 15;
    const milestones = [];
    while (xp >= level * 50) {
      xp -= level * 50;
      level += 1;
      if ([10, 20, 50].includes(level)) {
        const bonus = level === 10 ? 2 : level === 20 ? 5 : 15;
        milestones.push({ level, amount: bonus });
        await client.query(
          `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'PET_MILESTONE',$3)`,
          [req.member.id, bonus, makeReference("AMT-PET-MS")]
        );
      }
    }

    // skill levels up every 5 pet levels
    const skillLevel = Math.max(1, Math.floor(level / 5) + 1);

    const upd = await client.query(
      `
      UPDATE owned_pets SET
        ${col} = ${col} + $1,
        level = $2,
        xp = $3,
        energy = GREATEST(0, energy - 10),
        skill_level = $4,
        skill_power = skill_power + CASE WHEN $4 > skill_level THEN 2 ELSE 0 END
      WHERE id = $5
      RETURNING *
      `,
      [gain, level, xp, skillLevel, ownedPetId]
    );

    await client.query("COMMIT");
    res.json({
      ok: true,
      pet: serializePet(upd.rows[0]),
      gain,
      milestones,
      balance: await getBalance(req.member.id)
    });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("PET TRAIN ERROR:", e);
    res.status(500).json({ ok: false, error: e.message || "Train failed." });
  } finally {
    client.release();
  }
});

/* Energy packs */
app.post("/api/pets/energy-pack", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const ownedPetId = Number(req.body?.ownedPetId);
    const pack = String(req.body?.pack || "energy").toLowerCase();
    const cost = pack === "full" ? 3 : 1;
    await client.query("BEGIN");
    const pet = await loadOwnedPet(req.member.id, ownedPetId, client);
    if (!pet) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Pet not found." });
    }
    const bal = await getBalance(req.member.id, client);
    if (bal < cost) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Not enough AMT." });
    }
    await client.query(
      `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'PET_PACK',$3)`,
      [req.member.id, -cost, makeReference("AMT-PET-PACK")]
    );
    const energy = pack === "full" ? 100 : Math.min(100, Number(pet.energy) + 50);
    const happiness = pack === "full" ? 100 : Number(pet.happiness);
    const hunger = pack === "full" ? 100 : Number(pet.hunger);
    const upd = await client.query(
      `UPDATE owned_pets SET energy=$1, happiness=$2, hunger=$3, last_fed_at=CASE WHEN $4 THEN NOW() ELSE last_fed_at END WHERE id=$5 RETURNING *`,
      [energy, happiness, hunger, pack === "full", ownedPetId]
    );
    await client.query("COMMIT");
    res.json({ ok: true, message: pack === "full" ? "Full pack applied" : "Energy restored", pet: serializePet(upd.rows[0]) });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    res.status(500).json({ ok: false, error: e.message || "Pack failed." });
  } finally {
    client.release();
  }
});

/* Battle */
app.post("/api/pets/battle", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const ownedPetId = Number(req.body?.ownedPetId);
    await client.query("BEGIN");
    const pet = await loadOwnedPet(req.member.id, ownedPetId, client);
    if (!pet) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Pet not found." });
    }
    const p = applyHungerDecay(pet);
    if (p.hunger < 20) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Pet is too hungry to battle. Feed first." });
    }
    if (Number(pet.energy) < 15) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Not enough energy." });
    }

    const enemyPool = PET_SHOP_DEFAULTS;
    const enemy = enemyPool[Math.floor(Math.random() * enemyPool.length)];
    const enSkill = skillForElement(enemy.element);

    let myHp = Number(pet.hp);
    let enHp = enemy.hp;
    const myMax = myHp;
    const enMax = enHp;
    const rounds = [];
    const myPower = petPower(pet);
    const enPower = enemy.hp + enemy.atk * 2 + enemy.def + enemy.spd + enSkill.power;

    for (let i = 0; i < 6 && myHp > 0 && enHp > 0; i++) {
      const myDmg = Math.max(1, Math.floor(Number(pet.atk) + Number(pet.skill_power) * 0.3 - enemy.def * 0.2 + Math.random() * 8));
      const enDmg = Math.max(1, Math.floor(enemy.atk + enSkill.power * 0.25 - Number(pet.def) * 0.2 + Math.random() * 8));
      enHp = Math.max(0, enHp - myDmg);
      if (enHp > 0) myHp = Math.max(0, myHp - enDmg);
      rounds.push({ myHp, enHp, myDmg, enDmg });
    }

    const win = enHp <= 0 || (myHp > 0 && myPower >= enPower);
    if (!win && myHp <= 0) {
      // already lost
    }
    const finalWin = myHp > 0 && (enHp <= 0 || myPower > enPower * 0.9);
    const reward = finalWin ? Number((0.5 + Math.random() * 1.5).toFixed(2)) : Number((0.05 + Math.random() * 0.15).toFixed(2));

    await client.query(
      `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'PET_BATTLE',$3)`,
      [req.member.id, reward, makeReference("AMT-PET-BATTLE")]
    );

    let level = Number(pet.level);
    let xp = Number(pet.xp) + (finalWin ? 25 : 8);
    const milestones = [];
    while (xp >= level * 50) {
      xp -= level * 50;
      level += 1;
      if ([10, 20, 50].includes(level)) {
        const bonus = level === 10 ? 2 : level === 20 ? 5 : 15;
        milestones.push({ level, amount: bonus });
        await client.query(
          `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'PET_MILESTONE',$3)`,
          [req.member.id, bonus, makeReference("AMT-PET-MS")]
        );
      }
    }

    await client.query(
      `UPDATE owned_pets SET energy = GREATEST(0, energy - 15), hunger = GREATEST(0, hunger - 8), level=$1, xp=$2, skill_level=GREATEST(skill_level, $3) WHERE id=$4`,
      [level, xp, Math.max(1, Math.floor(level / 5) + 1), ownedPetId]
    );

    await client.query("COMMIT");

    res.json({
      ok: true,
      result: finalWin ? "WIN" : "LOSE",
      reward,
      opponent: "Wild " + enemy.name,
      opponentElement: enemy.element,
      opponentImage: "",
      petName: pet.name,
      petElement: pet.element,
      petImage: pet.image || "",
      myMaxHp: myMax,
      enMaxHp: enMax,
      rounds,
      milestones,
      skillUsed: pet.skill_name
    });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("PET BATTLE ERROR:", e);
    res.status(500).json({ ok: false, error: e.message || "Battle failed." });
  } finally {
    client.release();
  }
});

/* Starter pet */
app.get("/api/pets/starter-status", requireAuth, async (req, res) => {
  try {
    const r = await pool.query(`SELECT COUNT(*)::INT AS c FROM owned_pets WHERE member_id = $1`, [req.member.id]);
    res.json({ ok: true, claimed: Number(r.rows[0].c) > 0, canClaim: Number(r.rows[0].c) === 0 });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/api/pets/claim-starter", requireAuth, async (req, res) => {
  try {
    const r = await pool.query(`SELECT COUNT(*)::INT AS c FROM owned_pets WHERE member_id = $1`, [req.member.id]);
    if (Number(r.rows[0].c) > 0) {
      return res.status(409).json({ ok: false, error: "Starter already claimed." });
    }
    const sk = skillForElement("Earth");
    const ins = await pool.query(
      `
      INSERT INTO owned_pets
        (member_id, name, element, rarity, hp, atk, def, spd, skill_name, skill_power, hunger, energy, happiness)
      VALUES ($1,'Starter Pup','Earth','Common',100,20,15,15,$2,$3,100,100,100)
      RETURNING *
      `,
      [req.member.id, sk.name, sk.power]
    );
    res.json({ ok: true, message: "Starter pet claimed!", pet: serializePet(ins.rows[0]) });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message || "Claim failed." });
  }
});

/* Food shop — buy food/water */
app.get("/api/pets/food-shop", requireAuth, async (req, res) => {
  try {
    const inv = await ensurePetInventory(req.member.id);
    res.json({
      ok: true,
      inventory: {
        food: Number(inv.food),
        water: Number(inv.water),
        premium_meal: Number(inv.premium_meal)
      },
      items: Object.values(FOOD_SHOP).map((i) => ({
        id: i.key,
        name: i.name,
        price: i.price,
        hunger: i.hunger,
        happiness: i.happiness
      }))
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/api/pets/buy-food", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const itemKey = String(req.body?.item || req.body?.id || "food").toLowerCase();
    const qty = Math.max(1, Math.min(50, Number(req.body?.qty || 1) || 1));
    const item = FOOD_SHOP[itemKey];
    if (!item) {
      return res.status(400).json({ ok: false, error: "Unknown food item." });
    }
    const cost = Number((item.price * qty).toFixed(8));
    await client.query("BEGIN");
    await ensurePetInventory(req.member.id, client);
    const bal = await getBalance(req.member.id, client);
    if (bal < cost) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Not enough AMT." });
    }
    await client.query(
      `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'PET_FOOD',$3)`,
      [req.member.id, -cost, makeReference("AMT-PET-FOOD")]
    );
    await client.query(
      `
      UPDATE pet_inventory SET
        ${item.key} = ${item.key} + $1,
        updated_at = NOW()
      WHERE member_id = $2
      `,
      [qty, req.member.id]
    );
    await client.query("COMMIT");
    const inv = await ensurePetInventory(req.member.id);
    res.json({
      ok: true,
      message: `Bought ${qty}x ${item.name}`,
      inventory: { food: Number(inv.food), water: Number(inv.water), premium_meal: Number(inv.premium_meal) },
      balance: await getBalance(req.member.id)
    });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    res.status(500).json({ ok: false, error: e.message || "Buy food failed." });
  } finally {
    client.release();
  }
});

/* Feed one pet from inventory */
app.post("/api/pets/feed-item", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const ownedPetId = Number(req.body?.ownedPetId);
    const itemKey = String(req.body?.item || "food").toLowerCase();
    const item = FOOD_SHOP[itemKey];
    if (!item || !Number.isInteger(ownedPetId)) {
      return res.status(400).json({ ok: false, error: "ownedPetId and item required." });
    }
    await client.query("BEGIN");
    const pet = await loadOwnedPet(req.member.id, ownedPetId, client);
    if (!pet) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Pet not found." });
    }
    await ensurePetInventory(req.member.id, client);
    const inv = await client.query(`SELECT * FROM pet_inventory WHERE member_id = $1 FOR UPDATE`, [req.member.id]);
    const row = inv.rows[0];
    if (Number(row[item.key]) < 1) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: `No ${item.name} left. Buy some first.` });
    }
    await client.query(`UPDATE pet_inventory SET ${item.key} = ${item.key} - 1, updated_at = NOW() WHERE member_id = $1`, [req.member.id]);
    const hunger = Math.min(100, Number(applyHungerDecay(pet).hunger) + item.hunger);
    const happiness = Math.min(100, Number(pet.happiness) + item.happiness);
    const upd = await client.query(
      `UPDATE owned_pets SET hunger=$1, happiness=$2, last_fed_at=NOW() WHERE id=$3 RETURNING *`,
      [hunger, happiness, ownedPetId]
    );
    await client.query("COMMIT");
    res.json({ ok: true, pet: serializePet(upd.rows[0]), message: `Fed ${item.name}` });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    res.status(500).json({ ok: false, error: e.message || "Feed failed." });
  } finally {
    client.release();
  }
});

/* ONE-CLICK feed all hungry pets */
app.post("/api/pets/feed-all", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await ensurePetInventory(req.member.id, client);
    const petsR = await client.query(
      `SELECT * FROM owned_pets WHERE member_id = $1 AND is_listed = FALSE ORDER BY id ASC`,
      [req.member.id]
    );
    const invR = await client.query(`SELECT * FROM pet_inventory WHERE member_id = $1 FOR UPDATE`, [req.member.id]);
    let food = Number(invR.rows[0].food);
    let water = Number(invR.rows[0].water);
    let premium = Number(invR.rows[0].premium_meal);
    let fed = 0;
    const updated = [];

    for (const row of petsR.rows) {
      const p = applyHungerDecay(row);
      if (p.hunger >= 85) continue;

      let used = null;
      if (p.hunger < 40 && premium > 0) {
        premium--; used = FOOD_SHOP.premium_meal;
      } else if (food > 0) {
        food--; used = FOOD_SHOP.food;
      } else if (water > 0) {
        water--; used = FOOD_SHOP.water;
      } else {
        // pay AMT for basic food
        const cost = FOOD_SHOP.food.price;
        const bal = await getBalance(req.member.id, client);
        if (bal < cost) continue;
        await client.query(
          `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'PET_FOOD',$3)`,
          [req.member.id, -cost, makeReference("AMT-PET-FEEDALL")]
        );
        used = FOOD_SHOP.food;
      }

      if (!used) continue;
      const hunger = Math.min(100, p.hunger + used.hunger);
      const happiness = Math.min(100, Number(row.happiness) + used.happiness);
      const upd = await client.query(
        `UPDATE owned_pets SET hunger=$1, happiness=$2, last_fed_at=NOW() WHERE id=$3 RETURNING *`,
        [hunger, happiness, row.id]
      );
      updated.push(serializePet(upd.rows[0]));
      fed++;
    }

    await client.query(
      `UPDATE pet_inventory SET food=$1, water=$2, premium_meal=$3, updated_at=NOW() WHERE member_id=$4`,
      [food, water, premium, req.member.id]
    );
    await client.query("COMMIT");

    res.json({
      ok: true,
      fed,
      pets: updated,
      inventory: { food, water, premium_meal: premium },
      message: fed > 0 ? `Fed ${fed} pet(s)` : "No pets needed food (or not enough supplies/AMT)",
      balance: await getBalance(req.member.id)
    });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("FEED ALL ERROR:", e);
    res.status(500).json({ ok: false, error: e.message || "Feed all failed." });
  } finally {
    client.release();
  }
});

/* Outpost war */
app.get("/api/pets/outpost", requireAuth, async (req, res) => {
  try {
    // ensure trophies column exists
    try {
      await pool.query(`ALTER TABLE outpost_state ADD COLUMN IF NOT EXISTS trophies INT NOT NULL DEFAULT 0`);
      await pool.query(`ALTER TABLE outpost_state ADD COLUMN IF NOT EXISTS shield_until TIMESTAMPTZ`);
    } catch (_) {}

    await pool.query(
      `INSERT INTO outpost_state (member_id) VALUES ($1) ON CONFLICT (member_id) DO NOTHING`,
      [req.member.id]
    );
    const r = await pool.query(`SELECT * FROM outpost_state WHERE member_id = $1`, [req.member.id]);
    const pets = await pool.query(
      `SELECT id, name, level, element, skill_name, skill_level, energy, hunger, atk, def, spd
       FROM owned_pets WHERE member_id=$1 AND COALESCE(is_listed,FALSE)=FALSE ORDER BY level DESC, id DESC`,
      [req.member.id]
    );
    const row = r.rows[0] || {};
    const last = row.last_war_at ? new Date(row.last_war_at).getTime() : 0;
    const cdMs = 3 * 60 * 1000; // 3 min cooldown
    const nextAttackAt = last ? last + cdMs : 0;
    res.json({
      ok: true,
      outpost: {
        level: row.outpost_level || 1,
        wins: row.wins || 0,
        losses: row.losses || 0,
        trophies: row.trophies || 0,
        lastWarAt: row.last_war_at || null,
        cooldownUntil: nextAttackAt > Date.now() ? nextAttackAt : null,
        shieldUntil: row.shield_until || null
      },
      defenders: pets.rows
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/api/pets/outpost-war", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const ownedPetId = Number(req.body?.ownedPetId || req.body?.petId || req.body?.id);
    if (!ownedPetId) {
      return res.status(400).json({ ok: false, error: "Select a pet for war." });
    }

    try {
      await client.query(`ALTER TABLE outpost_state ADD COLUMN IF NOT EXISTS trophies INT NOT NULL DEFAULT 0`);
    } catch (_) {}

    await client.query("BEGIN");
    await client.query(
      `INSERT INTO outpost_state (member_id) VALUES ($1) ON CONFLICT (member_id) DO NOTHING`,
      [req.member.id]
    );

    // Cooldown 3 minutes
    const st0 = await client.query(
      `SELECT * FROM outpost_state WHERE member_id = $1 FOR UPDATE`,
      [req.member.id]
    );
    const last = st0.rows[0]?.last_war_at ? new Date(st0.rows[0].last_war_at).getTime() : 0;
    const cdMs = 3 * 60 * 1000;
    if (last && Date.now() - last < cdMs) {
      const left = Math.ceil((cdMs - (Date.now() - last)) / 1000);
      await client.query("ROLLBACK");
      return res.status(429).json({
        ok: false,
        error: `Cooldown ${left}s — wait before next raid.`,
        cooldownUntil: last + cdMs
      });
    }

    const pet = await loadOwnedPet(req.member.id, ownedPetId, client);
    if (!pet) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Pet not found in My Pets." });
    }
    const p = applyHungerDecay(pet);
    if (p.hunger < 25) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Pet too hungry for war. Feed first." });
    }
    if (Number(pet.energy) < 20) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Pet needs at least 20 energy." });
    }

    const power = petPower(pet);
    const enemyPower = 80 + Math.floor(Math.random() * 120) + Number(pet.level) * 5;
    const skillBonus = Number(pet.skill_power || pet.power || 10) * Number(pet.skill_level || 1);
    const win = power + skillBonus + Math.random() * 40 > enemyPower;

    const reward = win
      ? Number((1 + Math.random() * 3 + Number(pet.level) * 0.1).toFixed(2))
      : Number((0.1 + Math.random() * 0.3).toFixed(2));
    const trophyDelta = win ? (3 + Math.floor(Math.random() * 5)) : -Math.max(1, Math.floor(Math.random() * 3));

    await client.query(
      `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'OUTPOST_WAR',$3)`,
      [req.member.id, reward, makeReference("AMT-OUTPOST")]
    );

    await client.query(
      `UPDATE owned_pets SET energy = GREATEST(0, energy - 20), hunger = GREATEST(0, hunger - 12) WHERE id = $1`,
      [ownedPetId]
    );

    await client.query(
      `
      UPDATE outpost_state SET
        wins = wins + $1,
        losses = losses + $2,
        trophies = GREATEST(0, COALESCE(trophies,0) + $4),
        outpost_level = GREATEST(outpost_level, 1 + FLOOR((wins + $1) / 5)),
        last_war_at = NOW(),
        updated_at = NOW()
      WHERE member_id = $3
      `,
      [win ? 1 : 0, win ? 0 : 1, req.member.id, trophyDelta]
    );

    await client.query("COMMIT");
    const st = await pool.query(`SELECT * FROM outpost_state WHERE member_id = $1`, [req.member.id]);

    res.json({
      ok: true,
      result: win ? "WIN" : "LOSE",
      reward,
      trophyDelta,
      skillUsed: pet.skill_name || pet.ability || "Basic Strike",
      skillLevel: pet.skill_level || 1,
      enemyPower,
      yourPower: power + skillBonus,
      outpost: {
        level: st.rows[0].outpost_level,
        wins: st.rows[0].wins,
        losses: st.rows[0].losses,
        trophies: st.rows[0].trophies || 0
      },
      message: win
        ? `Outpost war won! +${reward} AMT (${pet.skill_name || "skill"}) · Trophy ${trophyDelta >= 0 ? "+" : ""}${trophyDelta}`
        : `Outpost war lost. +${reward} AMT consolation · Trophy ${trophyDelta}`
    });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("OUTPOST WAR ERROR:", e);
    res.status(500).json({ ok: false, error: e.message || "Outpost war failed." });
  } finally {
    client.release();
  }
});

// Alias
app.post("/api/outpost/war", requireAuth, (req, res) => {
  req.url = "/api/pets/outpost-war";
  app.handle(req, res);
});


/* Minimal eggs/listings stubs so frontend does not hard-crash */
app.get("/api/pets/eggs", requireAuth, async (req, res) => {
  try {
    const r = await pool.query(`SELECT * FROM pet_eggs WHERE member_id=$1 ORDER BY id DESC`, [req.member.id]);
    res.json({ ok: true, eggs: r.rows });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/api/pets/breed", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const p1 = Number(req.body?.pet1Id);
    const p2 = Number(req.body?.pet2Id);
    if (!p1 || !p2 || p1 === p2) {
      return res.status(400).json({ ok: false, error: "Select two different pets." });
    }
    const cost = 1;
    await client.query("BEGIN");
    const a = await loadOwnedPet(req.member.id, p1, client);
    const b = await loadOwnedPet(req.member.id, p2, client);
    if (!a || !b) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Pet not found." });
    }
    const bal = await getBalance(req.member.id, client);
    if (bal < cost) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Need 1 AMT to breed." });
    }
    await client.query(
      `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'PET_BREED',$3)`,
      [req.member.id, -cost, makeReference("AMT-BREED")]
    );
    const element = Math.random() < 0.5 ? a.element : b.element;
    const hatch = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const egg = await client.query(
      `
      INSERT INTO pet_eggs (member_id, element, gen, status, hatch_at, parent1_id, parent2_id)
      VALUES ($1,$2,$3,'INCUBATING',$4,$5,$6) RETURNING *
      `,
      [req.member.id, element, 1 + Math.max(0, 0), hatch.toISOString(), p1, p2]
    );
    await client.query("COMMIT");
    res.json({ ok: true, message: "Egg incubating — hatch in 24 hours", egg: egg.rows[0] });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    res.status(500).json({ ok: false, error: e.message || "Breed failed." });
  } finally {
    client.release();
  }
});

app.post("/api/pets/hatch", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const eggId = Number(req.body?.eggId);
    await client.query("BEGIN");
    const er = await client.query(
      `SELECT * FROM pet_eggs WHERE id=$1 AND member_id=$2 FOR UPDATE`,
      [eggId, req.member.id]
    );
    if (!er.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Egg not found." });
    }
    const egg = er.rows[0];
    if (egg.status === "HATCHED") {
      await client.query("ROLLBACK");
      return res.status(409).json({ ok: false, error: "Already hatched." });
    }
    if (new Date(egg.hatch_at).getTime() > Date.now()) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Egg still incubating." });
    }
    const sk = skillForElement(egg.element);
    const name = egg.element + " Hatchling";
    const pet = await client.query(
      `
      INSERT INTO owned_pets
        (member_id, name, element, rarity, hp, atk, def, spd, skill_name, skill_power, hunger, energy, happiness)
      VALUES ($1,$2,$3,'Rare',100,24,16,18,$4,$5,100,100,100)
      RETURNING *
      `,
      [req.member.id, name, egg.element, sk.name, sk.power]
    );
    await client.query(`UPDATE pet_eggs SET status='HATCHED' WHERE id=$1`, [eggId]);
    await client.query("COMMIT");
    res.json({ ok: true, message: "Delivered " + name, pet: serializePet(pet.rows[0]) });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    res.status(500).json({ ok: false, error: e.message || "Hatch failed." });
  } finally {
    client.release();
  }
});

app.get("/api/pets/listings", requireAuth, async (req, res) => {
  try {
    res.json({ ok: true, listings: [] });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/api/pets/list", requireAuth, async (req, res) => {
  res.status(501).json({ ok: false, error: "Public pet listing coming next update." });
});
app.post("/api/pets/list-egg", requireAuth, async (req, res) => {
  res.status(501).json({ ok: false, error: "Egg listing coming next update." });
});
app.post("/api/pets/cancel-egg-listing", requireAuth, async (req, res) => {
  res.json({ ok: true });
});
app.post("/api/pets/buy-listing", requireAuth, async (req, res) => {
  res.status(501).json({ ok: false, error: "P2P buy coming next update." });
});
app.post("/api/pets/buy-egg-listing", requireAuth, async (req, res) => {
  res.status(501).json({ ok: false, error: "P2P egg buy coming next update." });
});

/* =========================================================
ERROR HANDLER
========================================================= */

app.use(
  (err, req, res, next) => {
    console.error(
      "UNHANDLED ERROR:",
      err
    );

    if (
      res.headersSent
    ) {
      return next(err);
    }

    res
      .status(
        err.status || 500
      )
      .json({
        ok: false,

        error:
          err.message ||
          "Internal server error."
      });
  }
);

/* =========================================================
PI WALLET LINK (G... address for subscriptions / on-chain)
========================================================= */

app.post("/api/wallet/link-pi", requireAuth, async (req, res) => {
  try {
    const address = String(
      req.body?.piWalletAddress || req.body?.wallet || req.body?.address || ""
    )
      .trim()
      .toUpperCase();

    if (!/^G[A-Z2-7]{55}$/.test(address)) {
      return res.status(400).json({
        ok: false,
        error: "Invalid Pi Testnet wallet. Must be G… address (56 chars)."
      });
    }

    // Optional: prevent two members sharing same Pi wallet
    const taken = await pool.query(
      `SELECT id FROM members WHERE pi_wallet_address = $1 AND id <> $2 LIMIT 1`,
      [address, req.member.id]
    );
    if (taken.rows.length) {
      return res.status(409).json({
        ok: false,
        error: "This Pi wallet is already linked to another AMT account."
      });
    }

    await pool.query(
      `UPDATE members SET pi_wallet_address = $1, updated_at = NOW() WHERE id = $2`,
      [address, req.member.id]
    );

    res.json({
      ok: true,
      piWalletAddress: address,
      message: "Pi wallet linked."
    });
  } catch (e) {
    console.error("link-pi:", e);
    res.status(500).json({ ok: false, error: e.message || "Link failed." });
  }
});

app.delete("/api/wallet/link-pi", requireAuth, async (req, res) => {
  try {
    await pool.query(
      `UPDATE members SET pi_wallet_address = NULL, updated_at = NOW() WHERE id = $1`,
      [req.member.id]
    );
    res.json({ ok: true, message: "Pi wallet unlinked." });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message || "Unlink failed." });
  }
});

app.get("/api/wallet/link-pi", requireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT pi_wallet_address FROM members WHERE id = $1 LIMIT 1`,
      [req.member.id]
    );
    res.json({
      ok: true,
      piWalletAddress: r.rows[0]?.pi_wallet_address || null
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message || "Failed." });
  }
});

/* =========================================================
DEVELOPER ADMIN — credit AMT (set ADMIN_SECRET in Render env)
========================================================= */

// Developer credit — ADMIN_SECRET only (no Pi token required)
app.post("/api/admin/credit", async (req, res) => {
  try {
    const secret = process.env.ADMIN_SECRET || "";
    const provided = String(req.headers["x-admin-secret"] || req.body?.adminSecret || "");
    if (!secret || provided !== secret) {
      return res.status(403).json({ ok: false, error: "Forbidden. Set ADMIN_SECRET and send x-admin-secret header." });
    }

    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount === 0) {
      return res.status(400).json({ ok: false, error: "Invalid amount." });
    }

    const username = String(req.body?.username || "").trim();
    const piUid = String(req.body?.piUid || "").trim();
    if (!username && !piUid) {
      return res.status(400).json({
        ok: false,
        error: "Provide username or piUid (e.g. { username: \"utoy0913\", amount: 10000000 })."
      });
    }

    let memberId = null;
    if (username) {
      const m = await pool.query(
        `SELECT id FROM members WHERE LOWER(username) = LOWER($1) LIMIT 1`,
        [username]
      );
      if (!m.rows.length) {
        return res.status(404).json({
          ok: false,
          error: "Username not found. Login once as that user first, then credit."
        });
      }
      memberId = m.rows[0].id;
    } else {
      const m = await pool.query(
        `SELECT id FROM members WHERE pi_uid = $1 LIMIT 1`,
        [piUid]
      );
      if (!m.rows.length) {
        return res.status(404).json({ ok: false, error: "piUid not found. Login once first." });
      }
      memberId = m.rows[0].id;
    }

    const ref =
      "ADMIN-CREDIT-" +
      Date.now() +
      "-" +
      Math.random().toString(36).slice(2, 8);

    await pool.query(
      `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'ADMIN_CREDIT',$3)`,
      [memberId, amount, ref]
    );

    const bal = await getBalance(memberId);
    res.json({
      ok: true,
      memberId,
      username: username || null,
      credited: amount,
      balance: bal,
      reference: ref
    });
  } catch (e) {
    console.error("admin credit:", e);
    res.status(500).json({ ok: false, error: e.message || "Credit failed." });
  }
});

/** One-time bootstrap credit for developer (set in Render env) */
async function bootstrapDeveloperCredit() {
  try {
    const user = String(process.env.ADMIN_BOOTSTRAP_USERNAME || "utoy0913").trim();
    const amount = Number(process.env.ADMIN_BOOTSTRAP_AMOUNT || "100000000");
    const campaign = String(process.env.ADMIN_BOOTSTRAP_CAMPAIGN || "DEV100M_V1").trim();
    if (!user || !Number.isFinite(amount) || amount === 0) return;

    const m = await pool.query(
      `SELECT id FROM members WHERE LOWER(username) = LOWER($1) LIMIT 1`,
      [user]
    );
    if (!m.rows.length) {
      console.log(`[bootstrap] username ${user} not found yet — login once as ${user}, fund auto-credits`);
      return;
    }
    const memberId = m.rows[0].id;
    const already = await pool.query(
      `SELECT id FROM amt_ledger WHERE member_id = $1 AND type = 'ADMIN_CREDIT' AND reference LIKE $2 LIMIT 1`,
      [memberId, "BOOTSTRAP-" + campaign + "%"]
    );
    if (already.rows.length) {
      console.log(`[bootstrap] ${user} already has ${campaign} credit — skip`);
      return;
    }
    const ref = "BOOTSTRAP-" + campaign + "-" + Date.now();
    await pool.query(
      `INSERT INTO amt_ledger (member_id, amount, type, reference) VALUES ($1,$2,'ADMIN_CREDIT',$3)`,
      [memberId, amount, ref]
    );
    const bal = await getBalance(memberId);
    console.log(`[bootstrap] DEV FUND +${amount} AMT → ${user}. Balance: ${bal}`);
  } catch (e) {
    console.error("[bootstrap] failed:", e.message);
  }
}

/* =========================================================
AMT PREMIUM SUBSCRIPTION HOOK (Service ID 348)
========================================================= */

app.post("/api/premium/subscribe-hook", requireAuth, async (req, res) => {
  try {
    const serviceId = String(req.body?.serviceId || "348");
    const wallet = String(req.body?.wallet || "").trim();
    const txHash = String(req.body?.txHash || "").trim();
    const periods = String(req.body?.periods || "5");
    // If client reports success + has tx → active; else submitted
    let status = String(req.body?.status || "").toLowerCase();
    if (status !== "active" && status !== "submitted" && status !== "expired") {
      status = txHash ? "active" : "submitted";
    }
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS premium_subscriptions (
          id BIGSERIAL PRIMARY KEY,
          member_id BIGINT REFERENCES members(id) ON DELETE CASCADE,
          service_id TEXT NOT NULL,
          wallet TEXT,
          tx_hash TEXT,
          periods TEXT,
          status TEXT DEFAULT 'submitted',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query(
        `INSERT INTO premium_subscriptions (member_id, service_id, wallet, tx_hash, periods, status)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [req.member.id, serviceId, wallet, txHash, periods, status]
      );
    } catch (dbErr) {
      console.error("premium hook db:", dbErr.message);
    }
    res.json({
      ok: true,
      message: status === "active"
        ? "Premium subscription marked active."
        : "Premium subscription recorded.",
      serviceId,
      wallet,
      status
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message || "Hook failed" });
  }
});

/** One-time: mark existing submitted rows as active (has tx_hash) */
app.post("/api/admin/subscribers/activate-submitted", async (req, res) => {
  try {
    const secret = process.env.ADMIN_SECRET || "";
    const provided = String(req.headers["x-admin-secret"] || req.body?.adminSecret || "");
    if (!secret || provided !== secret) {
      return res.status(403).json({ ok: false, error: "Forbidden." });
    }
    const serviceId = String(req.body?.serviceId || req.query.serviceId || "348");
    const r = await pool.query(
      `
      UPDATE premium_subscriptions
      SET status = 'active'
      WHERE service_id = $1
        AND status = 'submitted'
        AND tx_hash IS NOT NULL
        AND tx_hash <> ''
      `,
      [serviceId]
    );
    res.json({
      ok: true,
      activated: r.rowCount || 0,
      serviceId,
      message: "Submitted records with tx_hash marked active."
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message || "Failed." });
  }
});

app.get("/api/premium/status", requireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT * FROM premium_subscriptions WHERE member_id = $1 ORDER BY id DESC LIMIT 1`,
      [req.member.id]
    ).catch(() => ({ rows: [] }));
    res.json({
      ok: true,
      hasRecord: r.rows.length > 0,
      latest: r.rows[0] || null
    });
  } catch (e) {
    res.json({ ok: true, hasRecord: false, latest: null });
  }
});

/**
 * Admin subscriber monitor (Phase A)
 * Header: x-admin-secret: <ADMIN_SECRET>
 * Query: ?serviceId=348 (optional)
 */
app.get("/api/admin/subscribers", async (req, res) => {
  try {
    const secret = process.env.ADMIN_SECRET || "";
    const provided = String(req.headers["x-admin-secret"] || req.query.adminSecret || "");
    if (!secret || provided !== secret) {
      return res.status(403).json({ ok: false, error: "Forbidden." });
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS premium_subscriptions (
        id BIGSERIAL PRIMARY KEY,
        member_id BIGINT REFERENCES members(id) ON DELETE CASCADE,
        service_id TEXT NOT NULL,
        wallet TEXT,
        tx_hash TEXT,
        periods TEXT,
        status TEXT DEFAULT 'submitted',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const serviceId = String(req.query.serviceId || "348").trim();
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));

    const stats = await pool.query(
      `
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status = 'submitted')::int AS submitted,
        COUNT(*) FILTER (WHERE status = 'active')::int AS active,
        COUNT(*) FILTER (WHERE status = 'expired')::int AS expired,
        COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled
      FROM premium_subscriptions
      WHERE service_id = $1
      `,
      [serviceId]
    );

    const list = await pool.query(
      `
      SELECT
        p.id,
        p.member_id,
        p.service_id,
        p.wallet,
        p.tx_hash,
        p.periods,
        p.status,
        p.created_at,
        m.username,
        m.pi_uid
      FROM premium_subscriptions p
      LEFT JOIN members m ON m.id = p.member_id
      WHERE p.service_id = $1
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT $2
      `,
      [serviceId, limit]
    );

    // Unique wallets / members (approx unique subscribers)
    const unique = await pool.query(
      `
      SELECT
        COUNT(DISTINCT member_id)::int AS unique_members,
        COUNT(DISTINCT NULLIF(wallet, ''))::int AS unique_wallets
      FROM premium_subscriptions
      WHERE service_id = $1
      `,
      [serviceId]
    );

    res.json({
      ok: true,
      serviceId,
      summary: {
        totalRecords: stats.rows[0]?.total || 0,
        submitted: stats.rows[0]?.submitted || 0,
        active: stats.rows[0]?.active || 0,
        expired: stats.rows[0]?.expired || 0,
        cancelled: stats.rows[0]?.cancelled || 0,
        uniqueMembers: unique.rows[0]?.unique_members || 0,
        uniqueWallets: unique.rows[0]?.unique_wallets || 0
      },
      subscribers: list.rows.map((row) => ({
        id: row.id,
        username: row.username || "—",
        piUid: row.pi_uid || null,
        wallet: row.wallet || null,
        txHash: row.tx_hash || null,
        periods: row.periods,
        status: row.status,
        createdAt: row.created_at
      }))
    });
  } catch (e) {
    console.error("admin subscribers:", e);
    res.status(500).json({ ok: false, error: e.message || "Failed." });
  }
});


/* =========================================================
   WAR OUTPOST + ALLIANCE (ported from Mainnet)
========================================================= */
async function ensureWarTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS war_outposts (
      id BIGSERIAL PRIMARY KEY,
      member_id BIGINT NOT NULL UNIQUE REFERENCES members(id) ON DELETE CASCADE,
      hp INT NOT NULL DEFAULT 100,
      max_hp INT NOT NULL DEFAULT 100,
      defense INT NOT NULL DEFAULT 10,
      trophy INT NOT NULL DEFAULT 0,
      level INT NOT NULL DEFAULT 1,
      last_raid_at TIMESTAMPTZ,
      last_defend_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS war_attacks (
      id BIGSERIAL PRIMARY KEY,
      attacker_id BIGINT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      defender_id BIGINT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      damage INT NOT NULL DEFAULT 0,
      loot_amt NUMERIC(18,8) NOT NULL DEFAULT 0,
      result TEXT NOT NULL,
      attacker_trophy_delta INT NOT NULL DEFAULT 0,
      defender_trophy_delta INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_war_attacks_attacker ON war_attacks(attacker_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_war_attacks_defender ON war_attacks(defender_id, created_at DESC);
  `);
  // Phase 2 columns
  await pool.query(`
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS gold INT NOT NULL DEFAULT 200;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS elixir INT NOT NULL DEFAULT 150;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS warriors INT NOT NULL DEFAULT 3;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS archers INT NOT NULL DEFAULT 2;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS tanks INT NOT NULL DEFAULT 0;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS last_collect_at TIMESTAMPTZ;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS hero_level INT NOT NULL DEFAULT 1;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS hero_xp INT NOT NULL DEFAULT 0;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS hero_skill TEXT NOT NULL DEFAULT 'snipe';
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS win_streak INT NOT NULL DEFAULT 0;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS fort_watch INT NOT NULL DEFAULT 0;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS fort_barracks INT NOT NULL DEFAULT 0;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS fort_vault INT NOT NULL DEFAULT 0;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS fort_wall INT NOT NULL DEFAULT 0;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS fort_tower INT NOT NULL DEFAULT 0;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS shield_until TIMESTAMPTZ;
    ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS shield_used_day DATE;
  `);
}

const WAR_HERO_SKILLS = {
  snipe:  { id: "snipe",  name: "Snipe",  desc: "Bonus damage vs outpost HP", icon: "🎯" },
  volley: { id: "volley", name: "Volley", desc: "Bonus Gold + Elixir on win", icon: "🏹" },
  mark:   { id: "mark",   name: "Mark",   desc: "Ignore part of enemy defense", icon: "💥" }
};

function warHeroXpNeeded(level) {
  return 40 + Number(level) * 25;
}


function warArmyPower(o) {
  const w = Number(o.warriors) || 0;
  const a = Number(o.archers) || 0;
  const t = Number(o.tanks) || 0;
  const hl = Number(o.hero_level) || 1;
  const barracks = Number(o.fort_barracks) || 0;
  // Troops + Archer Hero + barracks fort
  return w * 4 + a * 5 + t * 6 + hl * 12 + Number(o.level) * 3 + Math.floor(Number(o.defense) / 4) + barracks * 5;
}

function warOutpostPublic(o) {
  const hl = Number(o.hero_level) || 1;
  const hx = Number(o.hero_xp) || 0;
  const skillId = String(o.hero_skill || "snipe");
  const skill = WAR_HERO_SKILLS[skillId] || WAR_HERO_SKILLS.snipe;
  return {
    hp: o.hp,
    maxHp: o.max_hp,
    defense: o.defense,
    trophy: o.trophy,
    level: o.level,
    gold: o.gold != null ? o.gold : 0,
    elixir: o.elixir != null ? o.elixir : 0,
    warriors: o.warriors != null ? o.warriors : 0,
    archers: o.archers != null ? o.archers : 0,
    tanks: o.tanks != null ? o.tanks : 0,
    armyPower: warArmyPower(o),
    hero: {
      name: "Archer Hero",
      level: hl,
      xp: hx,
      xpNext: warHeroXpNeeded(hl),
      skillId: skill.id,
      skillName: skill.name,
      skillDesc: skill.desc,
      skillIcon: skill.icon,
      skills: Object.values(WAR_HERO_SKILLS)
    },
    winStreak: Number(o.win_streak) || 0,
    fort: {
      watch: Number(o.fort_watch) || 0,
      barracks: Number(o.fort_barracks) || 0,
      vault: Number(o.fort_vault) || 0,
      wall: Number(o.fort_wall) || 0,
      tower: Number(o.fort_tower) || 0
    },
    shieldActive: warIsShielded(o),
    shieldSeconds: warShieldSeconds(o)
  };
}


async function getOrCreateOutpost(memberId, client) {
  const db = client || pool;
  let r = await db.query(`SELECT * FROM war_outposts WHERE member_id = $1`, [memberId]);
  if (r.rows.length) return r.rows[0];
  r = await db.query(
    `INSERT INTO war_outposts (member_id) VALUES ($1)
     ON CONFLICT (member_id) DO UPDATE SET updated_at = NOW()
     RETURNING *`,
    [memberId]
  );
  return r.rows[0];
}


/** One-time: refund WAR_UPGRADE/WAR_REPAIR spend, reset outpost combat stats, cap future at Lv100 */
async function warSoftResetAndRefundOnce() {
  try {
    await ensureWarTables();
    // Already ran?
    const flag = await pool.query(
      `SELECT 1 FROM amt_ledger WHERE reference = 'WAR-SOFT-RESET-V1' LIMIT 1`
    );
    if (flag.rows.length) return;

    const spends = await pool.query(
      `SELECT member_id, COALESCE(SUM(ABS(amount)),0)::float AS spent
       FROM amt_ledger
       WHERE type IN ('WAR_UPGRADE', 'WAR_REPAIR')
       GROUP BY member_id
       HAVING COALESCE(SUM(ABS(amount)),0) > 0`
    );

    let client;

    try {

      client = await pool.connect();
      await client.query("BEGIN");
      // Marker so we never double-refund
      await client.query(
        `INSERT INTO amt_ledger (member_id, amount, type, reference)
         SELECT id, 0, 'SYSTEM', 'WAR-SOFT-RESET-V1' FROM members ORDER BY id ASC LIMIT 1
         ON CONFLICT DO NOTHING`
      );
      // If unique on reference fails for amount 0, try another approach
      for (const row of spends.rows) {
        const mid = row.member_id;
        const spent = Math.round(Number(row.spent) * 1e8) / 1e8;
        if (spent <= 0) continue;
        const ref = "WAR-REFUND-" + mid + "-V1";
        const exists = await client.query(
          `SELECT id FROM amt_ledger WHERE reference = $1 LIMIT 1`,
          [ref]
        );
        if (exists.rows.length) continue;
        await client.query(
          `INSERT INTO amt_ledger (member_id, amount, type, reference)
           VALUES ($1, $2, 'WAR_REFUND', $3)`,
          [mid, spent, ref]
        );
        // Back to zero combat stats (keep trophy / army / hero / resources)
        await client.query(
          `UPDATE war_outposts SET
             level = 1,
             hp = $1,
             max_hp = $1,
             defense = $2,
             updated_at = NOW()
           WHERE member_id = $3`,
          [WAR_BASE_HP, WAR_BASE_DEF, mid]
        );
      }
      // Clamp anyone with no spend record but crazy stats
      await client.query(
        `UPDATE war_outposts SET
           level = LEAST(level, $1),
           defense = CASE WHEN level > $1 OR defense > 500 THEN $2 ELSE defense END,
           max_hp = CASE WHEN level > $1 OR max_hp > 3000 THEN $3 ELSE max_hp END,
           hp = LEAST(hp, CASE WHEN level > $1 OR max_hp > 3000 THEN $3 ELSE max_hp END),
           updated_at = NOW()
         WHERE level > $1 OR defense > 500 OR max_hp > 3000`,
        [WAR_MAX_LEVEL, WAR_BASE_DEF, WAR_BASE_HP]
      );
      // Ensure marker exists even if no spends
      await client.query(
        `INSERT INTO amt_ledger (member_id, amount, type, reference)
         SELECT m.id, 0, 'SYSTEM', 'WAR-SOFT-RESET-V1'
         FROM members m
         WHERE NOT EXISTS (SELECT 1 FROM amt_ledger l WHERE l.reference = 'WAR-SOFT-RESET-V1')
         ORDER BY m.id ASC
         LIMIT 1`
      );
      await client.query("COMMIT");
      console.log("WAR soft reset + refunds applied:", spends.rows.length, "miners");
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch (_) {}
      console.error("WAR soft reset failed:", e.message || e);
    } finally {
      if (client) try { client.release(); } catch (_r) {}
    }
  } catch (e) {
    console.error("WAR soft reset outer:", e.message || e);
  }
}

const WAR_UPGRADE_COST = 0.5; // soft economy pre-value; raise later on Mainnet value
const WAR_MAX_LEVEL = 999999; // no soft cap until token has value
const WAR_BASE_HP = 100;
const WAR_BASE_DEF = 10;

const WAR_RAID_COOLDOWN_MS = 3 * 60 * 1000; // 3 min between raids
const WAR_RAIDS_PER_DAY = 12; // max raids per UTC day
const WAR_SHIELD_MS = 12 * 60 * 60 * 1000; // manual shield duration 12h
const WAR_SHIELD_PER_DAY = 1; // how many times can activate per UTC day

function warPowerScore(o) {
  return Number(o.defense || 0) + Number(o.level || 1) * 10 + Number(o.hero_level || 1) * 3;
}
function warIsShielded(o) {
  if (!o || !o.shield_until) return false;
  return new Date(o.shield_until).getTime() > Date.now();
}
function warShieldSeconds(o) {
  if (!warIsShielded(o)) return 0;
  return Math.ceil((new Date(o.shield_until).getTime() - Date.now()) / 1000);
}
function warBracketTier(o) {
  const p = warPowerScore(o);
  // Clear high vs low bands
  if (p < 80) return 0;       // starter
  if (p < 200) return 1;      // low
  if (p < 450) return 2;      // mid
  if (p < 900) return 3;      // high
  if (p < 2000) return 4;     // elite
  return 5;                   // legend
}
function warInBracket(a, b, relaxed) {
  const ta = warBracketTier(a);
  const tb = warBracketTier(b);
  if (!relaxed) return ta === tb;
  return Math.abs(ta - tb) <= 1; // adjacent tier only when pool is thin
}



app.get("/api/war/status", requireAuth, async (req, res) => {
  try {
    await ensureWarTables();
    await pool.query(`ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS fort_wall INT NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS fort_tower INT NOT NULL DEFAULT 0`);
    // Soft reset disabled — community prefers brackets only
    const outpost = await getOrCreateOutpost(req.member.id);
    const log = await pool.query(
      `SELECT a.*, 
              atk.username AS attacker_username,
              def.username AS defender_username
       FROM war_attacks a
       LEFT JOIN members atk ON atk.id = a.attacker_id
       LEFT JOIN members def ON def.id = a.defender_id
       WHERE a.attacker_id = $1 OR a.defender_id = $1
       ORDER BY a.created_at DESC
       LIMIT 20`,
      [req.member.id]
    );
    let nextRaidIn = 0;
    if (outpost.last_raid_at) {
      const left = WAR_RAID_COOLDOWN_MS - (Date.now() - new Date(outpost.last_raid_at).getTime());
      if (left > 0) nextRaidIn = Math.ceil(left / 1000);
    }
    let shieldSeconds = warShieldSeconds(outpost);
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    let raidsToday = 0;
    try {
      const rc = await pool.query(
        `SELECT COUNT(*)::int AS c FROM war_attacks
         WHERE attacker_id = $1 AND created_at >= $2`,
        [req.member.id, dayStart.toISOString()]
      );
      raidsToday = rc.rows[0]?.c || 0;
    } catch (_) {}
    const raidsLeft = Math.max(0, WAR_RAIDS_PER_DAY - raidsToday);
    // Trophy rank title
    const trop = Number(outpost.trophy) || 0;
    let rankTitle = "Recruit";
    if (trop >= 500) rankTitle = "Warlord";
    else if (trop >= 300) rankTitle = "Commander";
    else if (trop >= 150) rankTitle = "Captain";
    else if (trop >= 80) rankTitle = "Knight";
    else if (trop >= 30) rankTitle = "Scout";

    // Top trophy board
    let board = [];
    try {
      const br = await pool.query(
        `SELECT o.trophy, o.level, o.defense, m.username
         FROM war_outposts o
         JOIN members m ON m.id = o.member_id
         ORDER BY o.trophy DESC, o.level DESC
         LIMIT 10`
      );
      board = br.rows.map((r, i) => ({
        rank: i + 1,
        username: r.username || "miner",
        trophy: r.trophy,
        level: r.level,
        defense: r.defense
      }));
    } catch (_) {}

    const myRankRow = await pool.query(
      `SELECT COUNT(*)::int AS higher FROM war_outposts WHERE trophy > $1`,
      [outpost.trophy]
    );
    const myRank = (myRankRow.rows[0]?.higher || 0) + 1;

    res.json({
      ok: true,
      outpost: {
        ...warOutpostPublic(outpost),
        rankTitle: rankTitle,
        myRank: myRank
      },
      upgradeCost: WAR_UPGRADE_COST,
      nextRaidIn,
      shieldSeconds,
      shieldHours: 12,
      raidsToday: raidsToday,
      raidsLeft: raidsLeft,
      raidsPerDay: WAR_RAIDS_PER_DAY,
      board: board,
      log: log.rows.map((row) => ({
        id: row.id,
        result: row.result,
        damage: row.damage,
        lootAmt: Number(row.loot_amt),
        isAttacker: Number(row.attacker_id) === Number(req.member.id),
        otherUsername: Number(row.attacker_id) === Number(req.member.id)
          ? row.defender_username
          : row.attacker_username,
        trophyDelta: Number(row.attacker_id) === Number(req.member.id)
          ? row.attacker_trophy_delta
          : row.defender_trophy_delta,
        createdAt: row.created_at
      }))
    });
  } catch (e) {
    console.error("WAR STATUS:", e);
    res.status(500).json({ ok: false, error: e.message || "war status failed" });
  }
});

app.post("/api/war/upgrade", requireAuth, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await ensureWarTables();
    await client.query("BEGIN");
    await client.query(`SELECT id FROM members WHERE id = $1 FOR UPDATE`, [req.member.id]);
    const outpost = await getOrCreateOutpost(req.member.id, client);
    const cost = WAR_UPGRADE_COST;
    const bal = await getBalance(req.member.id, client);
    if (bal < cost) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Need " + cost + " AMT to upgrade (have " + bal + ")." });
    }
    await client.query(
      `INSERT INTO amt_ledger (member_id, amount, type, reference)
       VALUES ($1, $2, 'WAR_UPGRADE', $3)`,
      [req.member.id, -cost, makeReference("AMT-WARUP")]
    );
    const newDef = Number(outpost.defense) + 5;
    const newMax = Number(outpost.max_hp) + 20;
    const newHp = Math.min(newMax, Number(outpost.hp) + 20);
    const newLevel = Number(outpost.level) + 1;
    const upd = await client.query(
      `UPDATE war_outposts
       SET defense = $1, max_hp = $2, hp = $3, level = $4, updated_at = NOW()
       WHERE member_id = $5 RETURNING *`,
      [newDef, newMax, newHp, newLevel, req.member.id]
    );
    await client.query("COMMIT");
    const balance = await getBalance(req.member.id);
    res.json({
      ok: true,
      cost,
      balance,
      outpost: warOutpostPublic(upd.rows[0]),
      message: "Outpost upgraded! Def +5 · HP +20"
    });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    console.error("WAR UPGRADE:", e);
    res.status(500).json({ ok: false, error: e.message || "upgrade failed" });
  } finally {
    if (client) try { client.release(); } catch (_r) {}
  }
});

app.get("/api/war/targets", requireAuth, async (req, res) => {
  try {
    await ensureWarTables();
    const me = await getOrCreateOutpost(req.member.id);
    // Include SHIELDED bases — visible but not raidable
    const rows = await pool.query(
      `SELECT o.member_id, o.hp, o.max_hp, o.defense, o.trophy, o.level,
              COALESCE(o.hero_level,1) AS hero_level, o.last_defend_at, m.username
       FROM war_outposts o
       JOIN members m ON m.id = o.member_id
       WHERE o.member_id <> $1 AND o.hp > 0
       ORDER BY ABS( (o.defense + o.level * 10 + COALESCE(o.hero_level,1)*3) - $2 ) ASC
       LIMIT 50`,
      [req.member.id, warPowerScore(me)]
    );

    // Same tier first, then adjacent tier if few
    let list = rows.rows.filter((r) => warInBracket(me, r, false));
    if (list.length < 5) {
      const adj = rows.rows.filter((r) => warInBracket(me, r, true));
      const seen = new Set(list.map((x) => x.member_id));
      for (const r of adj) {
        if (!seen.has(r.member_id)) { list.push(r); seen.add(r.member_id); }
      }
    }
    list = list.slice(0, 10);

    // Low tier: show brand-new outposts as optional targets
    if (list.length < 3 && warBracketTier(me) <= 1) {
      const extra = await pool.query(
        `SELECT m.id AS member_id, m.username,
                100 AS hp, 100 AS max_hp, 10 AS defense, 0 AS trophy, 1 AS level, 1 AS hero_level,
                NULL::timestamptz AS last_defend_at
         FROM members m
         WHERE m.id <> $1
           AND NOT EXISTS (SELECT 1 FROM war_outposts w WHERE w.member_id = m.id)
         ORDER BY RANDOM()
         LIMIT $2`,
        [req.member.id, Math.max(1, 5 - list.length)]
      );
      list = list.concat(extra.rows);
    }

    res.json({
      ok: true,
      myPower: warPowerScore(me),
      myTier: warBracketTier(me),
      bracket: "tier-level-defense",
      targets: list.map((r) => ({
          memberId: r.member_id,
          username: r.username || ("miner#" + r.member_id),
          hp: r.hp,
          maxHp: r.max_hp,
          defense: r.defense,
          trophy: r.trophy,
          level: r.level,
          power: warPowerScore(r),
          tier: warBracketTier(r),
          shieldSeconds: warShieldSeconds(r)
        }))
    });
  } catch (e) {
    console.error("WAR TARGETS:", e);
    res.status(500).json({ ok: false, error: e.message || "targets failed" });
  }
});

app.post("/api/war/raid", requireAuth, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await ensureWarTables();
    const targetId = Number(req.body?.targetId);
    if (!targetId || targetId === Number(req.member.id)) {
      return res.status(400).json({ ok: false, error: "Pick a valid target." });
    }
    await client.query("BEGIN");
    await client.query(`SELECT id FROM members WHERE id = $1 FOR UPDATE`, [req.member.id]);

    const myO = await getOrCreateOutpost(req.member.id, client);
    if (myO.last_raid_at) {
      const left = WAR_RAID_COOLDOWN_MS - (Date.now() - new Date(myO.last_raid_at).getTime());
      if (left > 0) {
        await client.query("ROLLBACK");
        const sec = Math.ceil(left / 1000);
        return res.status(400).json({
          ok: false,
          error: "Cooldown " + sec + "s — try again soon."
        });
      }
    }
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const raidCount = await client.query(
      `SELECT COUNT(*)::int AS c FROM war_attacks
       WHERE attacker_id = $1 AND created_at >= $2`,
      [req.member.id, dayStart.toISOString()]
    );
    if ((raidCount.rows[0]?.c || 0) >= WAR_RAIDS_PER_DAY) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        ok: false,
        error: "Daily raid limit (" + WAR_RAIDS_PER_DAY + "). Resets UTC midnight."
      });
    }

    // lock target member row then outpost
    const tgtMem = await client.query(`SELECT id, username FROM members WHERE id = $1 FOR UPDATE`, [targetId]);
    if (!tgtMem.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Target not found." });
    }
    const defO = await getOrCreateOutpost(targetId, client);
    // Manual shield only (workers can protect base)
    if (warIsShielded(defO)) {
      await client.query("ROLLBACK");
      const hrs = Math.ceil(warShieldSeconds(defO) / 3600);
      return res.status(400).json({
        ok: false,
        error: "Target has manual shield · ~" + hrs + "h left."
      });
    }
    if (warIsShielded(myO)) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        ok: false,
        error: "You have shield ON — turn it off or wait to expire before raiding."
      });
    }
    // Level + defense bracket (fair matchmaking)
    // Bracket: same tier or adjacent only
    if (!warInBracket(myO, defO, true)) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        ok: false,
        error: "Outside your bracket (high/low level split). Pick a ka-bracket target."
      });
    }

    // Actual Archer Hero + skill
    const skillId = String(req.body?.skill || myO.hero_skill || "snipe").toLowerCase();
    const skill = WAR_HERO_SKILLS[skillId] || WAR_HERO_SKILLS.snipe;
    const heroLv = Number(myO.hero_level) || 1;
    let defMul = 0.3;
    if (skill.id === "mark") defMul = 0.18; // ignore more defense
    const atkPower = 12 + warArmyPower(myO) + (skill.id === "snipe" ? (8 + heroLv * 2) : 0);
    const watch = Number(defO.fort_watch) || 0;
    const wall = Number(defO.fort_wall) || 0;
    const tower = Number(defO.fort_tower) || 0;
    const defPower = 8 + Number(defO.defense) + Math.floor(warArmyPower(defO) * 0.25) + watch * 8 + wall * 6 + tower * 12;
    let damage = Math.max(5, atkPower - Math.floor(defPower * defMul) + Math.floor(Math.random() * 12) - 3);
    if (skill.id === "snipe") damage += 5 + heroLv;
    damage = Math.min(damage, Number(defO.hp));
    const newHp = Math.max(0, Number(defO.hp) - damage);
    const win = damage >= 14 || newHp <= Number(defO.max_hp) * 0.4;

    let loot = 0;
    let goldLoot = 0;
    let elixirLoot = 0;
    let atkTrophy = 0;
    let defTrophy = 0;
    if (win) {
      loot = Math.round((0.12 + Math.random() * 0.28) * 100) / 100;
      goldLoot = 25 + Math.floor(Math.random() * 40) + Number(myO.archers || 0) * 2 + heroLv * 2;
      elixirLoot = 15 + Math.floor(Math.random() * 30) + Number(myO.warriors || 0) + heroLv;
      if (skill.id === "volley") {
        goldLoot = Math.floor(goldLoot * 1.45);
        elixirLoot = Math.floor(elixirLoot * 1.45);
      }
      atkTrophy = 8 + Math.floor(Math.random() * 5);
      defTrophy = -5;
      await client.query(
        `INSERT INTO amt_ledger (member_id, amount, type, reference)
         VALUES ($1, $2, 'WAR_LOOT', $3)`,
        [req.member.id, loot, makeReference("AMT-WARLOOT")]
      );
    } else {
      atkTrophy = -3;
      defTrophy = 4;
      loot = 0;
    }

    const vault = Number(defO.fort_vault) || 0;
    let stealG = win ? Math.max(0, Math.floor(goldLoot * 0.35) - vault * 5) : 0;
    let stealE = win ? Math.max(0, Math.floor(elixirLoot * 0.35) - vault * 4) : 0;
    // Dev outpost REFLEX — TEMPORARILY DISABLED (fair play)
    const defUname = String(tgtMem.rows[0].username || "").trim().toLowerCase();
    const isDevOutpost = false; // was: defUname === "utoy0913"
    let reflexDmg = 0;
    let reflexNote = "";
    if (isDevOutpost) {
      // Strong HP reflect — hurts the attacker base
      reflexDmg = Math.max(25, Math.floor(damage * 0.85) + 15 + Math.floor(Math.random() * 15));
      // Dev almost never loses trophies; attackers cannot farm trophies here
      defTrophy = 0;
      if (win) {
        atkTrophy = -Math.max(8, Math.abs(Number(atkTrophy) || 0) + 6); // always lose trophies
      } else {
        atkTrophy = -Math.max(5, Math.abs(Number(atkTrophy) || 0) + 3);
      }
      // No resource steal from dev vault
      // (stealG/stealE zeroed below)
      reflexNote = " · ⚡ DEV REFLEX " + reflexDmg + " dmg · no trophy farm";
      stealG = 0;
      stealE = 0;
      goldLoot = Math.min(goldLoot, 5);
      elixirLoot = Math.min(elixirLoot, 5);
      loot = Math.min(loot, 1);
    }
    await client.query(
      `UPDATE war_outposts SET hp = $1, trophy = GREATEST(0, trophy + $2),
        gold = GREATEST(0, gold - $3), elixir = GREATEST(0, elixir - $4),
        win_streak = CASE WHEN $5 THEN 0 ELSE win_streak END,
        last_defend_at = NOW(), updated_at = NOW()
       WHERE member_id = $6`,
      [newHp, defTrophy, stealG, stealE, win, targetId]
    );
    if (isDevOutpost && reflexDmg > 0) {
      // HP reflect only here — trophy applied in main attacker update (no double-count)
      await client.query(
        `UPDATE war_outposts SET hp = GREATEST(10, hp - $1), updated_at = NOW()
         WHERE member_id = $2`,
        [reflexDmg, req.member.id]
      );
      // 30 min auto-shield on dev base after raid (anti-farm while BC)
      try {
        await client.query(
          `UPDATE war_outposts SET shield_until = GREATEST(COALESCE(shield_until, NOW()), NOW() + INTERVAL '30 minutes'),
            updated_at = NOW()
           WHERE member_id = $1`,
          [targetId]
        );
      } catch (shErr) {
        console.warn("dev shield:", shErr && shErr.message);
      }
    }
    // Hero XP on every raid; more on win
    let hx = Number(myO.hero_xp) || 0;
    let hl = Number(myO.hero_level) || 1;
    hx += win ? (18 + Math.floor(damage / 5)) : 6;
    while (hx >= warHeroXpNeeded(hl) && hl < 50) {
      hx -= warHeroXpNeeded(hl);
      hl += 1;
    }
    let streak = Number(myO.win_streak) || 0;
    streak = win ? (streak + 1) : 0;
    // Streak loot bonus
    if (win && streak >= 3) {
      const mult = Math.min(1.5, 1 + streak * 0.05);
      goldLoot = Math.floor(goldLoot * mult);
      elixirLoot = Math.floor(elixirLoot * mult);
      loot = Math.round(loot * Math.min(1.35, 1 + streak * 0.03) * 100) / 100;
    }
    // Vault protects some defender resources already handled; attacker update:
    await client.query(
      `UPDATE war_outposts SET trophy = GREATEST(0, trophy + $1), last_raid_at = NOW(),
        gold = gold + $2, elixir = elixir + $3,
        hero_xp = $4, hero_level = $5, hero_skill = $6, win_streak = $7,
        updated_at = NOW()
       WHERE member_id = $8`,
      [atkTrophy, goldLoot, elixirLoot, hx, hl, skill.id, streak, req.member.id]
    );
    // slow HP regen for defender if wiped
    if (newHp === 0) {
      await client.query(
        `UPDATE war_outposts SET hp = GREATEST(20, FLOOR(max_hp * 0.25)) WHERE member_id = $1`,
        [targetId]
      );
    }

    await client.query(
      `INSERT INTO war_attacks
        (attacker_id, defender_id, damage, loot_amt, result, attacker_trophy_delta, defender_trophy_delta)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        req.member.id,
        targetId,
        damage,
        loot,
        win ? "WIN" : "LOSS",
        atkTrophy,
        defTrophy
      ]
    );

    await client.query("COMMIT");
    if (win) {
      try { await bumpMission(req.member.id, "raid", 1); } catch (_) {}
    }
    const balance = await getBalance(req.member.id);
    const myAfter = await getOrCreateOutpost(req.member.id);
    res.json({
      ok: true,
      result: win ? "WIN" : "LOSS",
      damage,
      lootAmt: loot,
      goldLoot,
      elixirLoot,
      armyPower: warArmyPower(myO),
      skillUsed: skill.name,
      skillIcon: skill.ico,
      heroLevel: hl,
      winStreak: streak,
      trophyDelta: atkTrophy,
      targetUsername: tgtMem.rows[0].username,
      balance,
      outpost: warOutpostPublic(myAfter),
      reflex: !!isDevOutpost,
      reflexDamage: reflexDmg || 0,
      message: win
        ? ("Victory vs @" + (tgtMem.rows[0].username || "miner") + " · +" + loot + " AMT · +" + goldLoot + " Gold · Trophy " + (atkTrophy >= 0 ? "+" : "") + atkTrophy + (reflexNote || ""))
        : ("Raid failed vs @" + (tgtMem.rows[0].username || "miner") + " · Trophy " + atkTrophy + (reflexNote || ""))
    });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    console.error("WAR RAID:", e);
    res.status(500).json({ ok: false, error: e.message || "raid failed" });
  } finally {
    if (client) try { client.release(); } catch (_r) {}
  }
});



app.post("/api/war/hero/upgrade", requireAuth, async (req, res) => {
  try {
    await ensureWarTables();
    const o = await getOrCreateOutpost(req.member.id);
    const hl = Number(o.hero_level) || 1;
    if (hl >= 50) return res.status(400).json({ ok: false, error: "Hero max level 50." });
    const costG = 30 + hl * 15;
    const costE = 25 + hl * 12;
    if (Number(o.gold) < costG || Number(o.elixir) < costE) {
      return res.status(400).json({
        ok: false,
        error: "Need " + costG + " Gold + " + costE + " Elixir to upgrade hero."
      });
    }
    const need = warHeroXpNeeded(hl);
    // Instant level-up purchase (spend resources)
    const upd = await pool.query(
      `UPDATE war_outposts
       SET gold = gold - $1, elixir = elixir - $2,
           hero_level = hero_level + 1, hero_xp = 0, updated_at = NOW()
       WHERE member_id = $3 RETURNING *`,
      [costG, costE, req.member.id]
    );
    res.json({
      ok: true,
      outpost: warOutpostPublic(upd.rows[0]),
      message: "Archer Hero → Level " + (hl + 1) + "!"
    });
  } catch (e) {
    console.error("HERO UPGRADE:", e);
    res.status(500).json({ ok: false, error: e.message || "hero upgrade failed" });
  }
});

app.post("/api/war/hero/skill", requireAuth, async (req, res) => {
  try {
    await ensureWarTables();
    const skillId = String(req.body?.skill || "").toLowerCase();
    if (!WAR_HERO_SKILLS[skillId]) {
      return res.status(400).json({ ok: false, error: "Pick snipe, volley, or mark." });
    }
    const upd = await pool.query(
      `UPDATE war_outposts SET hero_skill = $1, updated_at = NOW()
       WHERE member_id = $2 RETURNING *`,
      [skillId, req.member.id]
    );
    if (!upd.rows.length) {
      await getOrCreateOutpost(req.member.id);
      const upd2 = await pool.query(
        `UPDATE war_outposts SET hero_skill = $1, updated_at = NOW()
         WHERE member_id = $2 RETURNING *`,
        [skillId, req.member.id]
      );
      return res.json({ ok: true, outpost: warOutpostPublic(upd2.rows[0]), message: "Skill set: " + WAR_HERO_SKILLS[skillId].name });
    }
    res.json({
      ok: true,
      outpost: warOutpostPublic(upd.rows[0]),
      message: "Active skill: " + WAR_HERO_SKILLS[skillId].name
    });
  } catch (e) {
    console.error("HERO SKILL:", e);
    res.status(500).json({ ok: false, error: e.message || "skill failed" });
  }
});



app.post("/api/war/shield", requireAuth, async (req, res) => {
  try {
    await ensureWarTables();
    const action = String(req.body?.action || "on").toLowerCase();
    const o = await getOrCreateOutpost(req.member.id);

    if (action === "off") {
      if (!warIsShielded(o)) {
        return res.json({ ok: true, outpost: warOutpostPublic(o), message: "Shield already off." });
      }
      const upd = await pool.query(
        `UPDATE war_outposts SET shield_until = NULL, updated_at = NOW()
         WHERE member_id = $1 RETURNING *`,
        [req.member.id]
      );
      return res.json({
        ok: true,
        outpost: warOutpostPublic(upd.rows[0]),
        message: "Shield OFF — base is open. You can raid again."
      });
    }

    // activate
    if (warIsShielded(o)) {
      return res.status(400).json({
        ok: false,
        error: "Shield already ON · " + Math.ceil(warShieldSeconds(o) / 3600) + "h left. Or turn OFF early."
      });
    }
    const today = new Date().toISOString().slice(0, 10);
    const usedDay = o.shield_used_day ? String(o.shield_used_day).slice(0, 10) : null;
    if (usedDay === today) {
      return res.status(400).json({
        ok: false,
        error: "Manual shield already used today (1x / day). Resets UTC midnight."
      });
    }
    const until = new Date(Date.now() + WAR_SHIELD_MS);
    const upd = await pool.query(
      `UPDATE war_outposts
       SET shield_until = $1, shield_used_day = $2::date, updated_at = NOW()
       WHERE member_id = $3 RETURNING *`,
      [until.toISOString(), today, req.member.id]
    );
    res.json({
      ok: true,
      outpost: warOutpostPublic(upd.rows[0]),
      message: "🛡️ Shield ON for 12 hours. Base protected. Cannot raid while shielded."
    });
  } catch (e) {
    console.error("WAR SHIELD:", e);
    res.status(500).json({ ok: false, error: e.message || "shield failed" });
  }
});

/* Phase 3 — Fort buildings + Revenge list */
const WAR_FORT = {
  watch:    { field: "fort_watch",    gold: 80,  elixir: 40,  max: 20, label: "Watchtower", bonus: "+Def in raids" },
  barracks: { field: "fort_barracks", gold: 100, elixir: 60,  max: 20, label: "Barracks",   bonus: "+Army power" },
  vault:    { field: "fort_vault",    gold: 90,  elixir: 70,  max: 15, label: "Vault",      bonus: "Protect loot" },
  wall:     { field: "fort_wall",     gold: 70,  elixir: 30,  max: 25, label: "Wall",       bonus: "+Def vs raids" },
  tower:    { field: "fort_tower",    gold: 110, elixir: 55,  max: 20, label: "Cannon Tower", bonus: "Heavy +Def" }
};

app.post("/api/war/fort", requireAuth, async (req, res) => {
  try {
    await ensureWarTables();
    // Hard guarantee Wall/Tower columns exist (older deploys)
    await pool.query(`ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS fort_wall INT NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE war_outposts ADD COLUMN IF NOT EXISTS fort_tower INT NOT NULL DEFAULT 0`);
    const kind = String(req.body?.kind || "").toLowerCase();
    const conf = WAR_FORT[kind];
    if (!conf) return res.status(400).json({ ok: false, error: "Build wall, tower, watch, barracks, or vault." });
    await getOrCreateOutpost(req.member.id);
    // Explicit read — avoid missing keys / stale row
    const lv = await pool.query(
      `SELECT COALESCE(fort_wall,0)::int AS fort_wall,
              COALESCE(fort_tower,0)::int AS fort_tower,
              COALESCE(fort_watch,0)::int AS fort_watch,
              COALESCE(fort_barracks,0)::int AS fort_barracks,
              COALESCE(fort_vault,0)::int AS fort_vault,
              COALESCE(gold,0)::int AS gold,
              COALESCE(elixir,0)::int AS elixir
       FROM war_outposts WHERE member_id = $1`,
      [req.member.id]
    );
    if (!lv.rows.length) return res.status(400).json({ ok: false, error: "Outpost not found" });
    const row = lv.rows[0];
    let cur = Number(row[conf.field]);
    if (!Number.isFinite(cur) || cur < 0) cur = 0;
    if (cur >= conf.max) {
      return res.status(400).json({
        ok: false,
        error: conf.label + " already max (" + cur + "/" + conf.max + ")"
      });
    }
    const needG = conf.gold * (cur + 1);
    const needE = conf.elixir * (cur + 1);
    if (Number(row.gold) < needG || Number(row.elixir) < needE) {
      return res.status(400).json({
        ok: false,
        error: "Need " + needG + "G + " + needE + "E for " + conf.label + " Lv" + (cur + 1) + " (you have " + row.gold + "G " + row.elixir + "E)"
      });
    }
    const upd = await pool.query(
      `UPDATE war_outposts
       SET gold = gold - $1, elixir = elixir - $2, ${conf.field} = COALESCE(${conf.field},0) + 1, updated_at = NOW()
       WHERE member_id = $3 RETURNING *`,
      [needG, needE, req.member.id]
    );
    res.json({
      ok: true,
      outpost: warOutpostPublic(upd.rows[0]),
      message: conf.label + " → Lv" + (cur + 1) + " · " + conf.bonus
    });
  } catch (e) {
    console.error("WAR FORT:", e);
    res.status(500).json({ ok: false, error: e.message || "fort failed" });
  }
});


/* CoC-style: SEARCH one opponent in bracket → preview → attack */
app.post("/api/war/search", requireAuth, async (req, res) => {
  try {
    await ensureWarTables();
    const me = await getOrCreateOutpost(req.member.id);
    const rows = await pool.query(
      `SELECT o.*, m.username
       FROM war_outposts o
       JOIN members m ON m.id = o.member_id
       WHERE o.member_id <> $1
       ORDER BY RANDOM()
       LIMIT 40`,
      [req.member.id]
    );
    const candidates = [];
    for (const r of rows.rows) {
      if (warIsShielded(r)) continue;
      if (!warInBracket(me, r, true)) continue;
      candidates.push(r);
    }
    if (!candidates.length) {
      return res.json({
        ok: true,
        found: false,
        message: "No open bases in your bracket right now. Try again or use Scout list."
      });
    }
    const pick = candidates[Math.floor(Math.random() * Math.min(candidates.length, 8))];
    const power = warPowerScore(pick);
    res.json({
      ok: true,
      found: true,
      target: {
        memberId: pick.member_id,
        username: pick.username || ("miner#" + pick.member_id),
        hp: pick.hp,
        maxHp: pick.max_hp,
        defense: pick.defense,
        trophy: pick.trophy,
        level: pick.level,
        power,
        armyPower: warArmyPower(pick),
        fort: {
          watch: Number(pick.fort_watch) || 0,
          wall: Number(pick.fort_wall) || 0,
          tower: Number(pick.fort_tower) || 0,
          vault: Number(pick.fort_vault) || 0
        },
        heroLevel: Number(pick.hero_level) || 1,
        gold: Number(pick.gold) || 0,
        elixir: Number(pick.elixir) || 0
      }
    });
  } catch (e) {
    console.error("WAR SEARCH:", e);
    res.status(500).json({ ok: false, error: e.message || "search failed" });
  }
});

app.get("/api/war/revenge", requireAuth, async (req, res) => {
  try {
    await ensureWarTables();
    const me = await getOrCreateOutpost(req.member.id);
    const rows = await pool.query(
      `SELECT DISTINCT ON (a.attacker_id)
          a.attacker_id AS member_id,
          m.username,
          o.hp, o.max_hp, o.defense, o.trophy, o.level,
          COALESCE(o.hero_level,1) AS hero_level,
          a.created_at AS last_hit
       FROM war_attacks a
       JOIN members m ON m.id = a.attacker_id
       LEFT JOIN war_outposts o ON o.member_id = a.attacker_id
       WHERE a.defender_id = $1 AND a.attacker_id <> $1
       ORDER BY a.attacker_id, a.created_at DESC
       LIMIT 12`,
      [req.member.id]
    );
    const list = rows.rows.filter((r) => warInBracket(me, {
      defense: r.defense || 10,
      level: r.level || 1,
      hero_level: r.hero_level || 1
    }, true));
    res.json({
      ok: true,
      revenge: list.map((r) => ({
        memberId: r.member_id,
        username: r.username || ("miner#" + r.member_id),
        hp: r.hp || 100,
        maxHp: r.max_hp || 100,
        defense: r.defense || 10,
        trophy: r.trophy || 0,
        level: r.level || 1,
        power: warPowerScore({
          defense: r.defense || 10,
          level: r.level || 1,
          hero_level: r.hero_level || 1
        }),
        lastHit: r.last_hit
      }))
    });
  } catch (e) {
    console.error("WAR REVENGE:", e);
    res.status(500).json({ ok: false, error: e.message || "revenge failed" });
  }
});

/* Phase 2 — collect resources + train troops */
app.post("/api/war/collect", requireAuth, async (req, res) => {
  try {
    await ensureWarTables();
    const o = await getOrCreateOutpost(req.member.id);
    const last = o.last_collect_at ? new Date(o.last_collect_at).getTime() : 0;
    const elapsedMin = Math.max(0, Math.floor((Date.now() - last) / 60000));
    // Cap 8h passive
    const mins = Math.min(elapsedMin || 30, 480);
    const goldGain = Math.floor(mins * (1.2 + Number(o.level) * 0.15));
    const elixirGain = Math.floor(mins * (0.9 + Number(o.level) * 0.1));
    const upd = await pool.query(
      `UPDATE war_outposts
       SET gold = gold + $1, elixir = elixir + $2, last_collect_at = NOW(), updated_at = NOW()
       WHERE member_id = $3 RETURNING *`,
      [Math.max(10, goldGain), Math.max(8, elixirGain), req.member.id]
    );
    res.json({
      ok: true,
      goldGain: Math.max(10, goldGain),
      elixirGain: Math.max(8, elixirGain),
      outpost: warOutpostPublic(upd.rows[0]),
      message: "Collected +" + Math.max(10, goldGain) + " Gold · +" + Math.max(8, elixirGain) + " Elixir"
    });
  } catch (e) {
    console.error("WAR COLLECT:", e);
    res.status(500).json({ ok: false, error: e.message || "collect failed" });
  }
});

const WAR_TRAIN = {
  warrior: { gold: 40, elixir: 20, field: "warriors", label: "Warrior" },
  archer:  { gold: 55, elixir: 35, field: "archers",  label: "Archer Hero" },
  tank:    { gold: 80, elixir: 50, field: "tanks",    label: "Tank" }
};

app.post("/api/war/train", requireAuth, async (req, res) => {
  try {
    await ensureWarTables();
    const unit = String(req.body?.unit || "").toLowerCase();
    const qty = Math.min(10, Math.max(1, Number(req.body?.qty) || 1));
    const conf = WAR_TRAIN[unit];
    if (!conf) return res.status(400).json({ ok: false, error: "Train warrior, archer, or tank." });
    const o = await getOrCreateOutpost(req.member.id);
    const needG = conf.gold * qty;
    const needE = conf.elixir * qty;
    if (Number(o.gold) < needG || Number(o.elixir) < needE) {
      return res.status(400).json({
        ok: false,
        error: "Need " + needG + " Gold + " + needE + " Elixir (have " + o.gold + "/" + o.elixir + ")."
      });
    }
    const maxArmy = 5 + Number(o.level) * 3;
    const total = Number(o.warriors||0) + Number(o.archers||0) + Number(o.tanks||0);
    if (total + qty > maxArmy) {
      return res.status(400).json({
        ok: false,
        error: "Army cap " + maxArmy + " (upgrade outpost level). Now " + total + "."
      });
    }
    const upd = await pool.query(
      `UPDATE war_outposts
       SET gold = gold - $1, elixir = elixir - $2, ${conf.field} = ${conf.field} + $3, updated_at = NOW()
       WHERE member_id = $4 RETURNING *`,
      [needG, needE, qty, req.member.id]
    );
    res.json({
      ok: true,
      unit,
      qty,
      outpost: warOutpostPublic(upd.rows[0]),
      message: "Trained " + qty + "x " + conf.label + " 🏹"
    });
  } catch (e) {
    console.error("WAR TRAIN:", e);
    res.status(500).json({ ok: false, error: e.message || "train failed" });
  }
});

app.post("/api/war/repair", requireAuth, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await ensureWarTables();
    const cost = 0.2;
    await client.query("BEGIN");
    await client.query(`SELECT id FROM members WHERE id = $1 FOR UPDATE`, [req.member.id]);
    const o = await getOrCreateOutpost(req.member.id, client);
    if (Number(o.hp) >= Number(o.max_hp)) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Outpost already full HP." });
    }
    const bal = await getBalance(req.member.id, client);
    if (bal < cost) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Need " + cost + " AMT to repair." });
    }
    await client.query(
      `INSERT INTO amt_ledger (member_id, amount, type, reference)
       VALUES ($1, $2, 'WAR_REPAIR', $3)`,
      [req.member.id, -cost, makeReference("AMT-WARREP")]
    );
    const healed = Math.min(Number(o.max_hp), Number(o.hp) + 30);
    const upd = await client.query(
      `UPDATE war_outposts SET hp = $1, updated_at = NOW() WHERE member_id = $2 RETURNING *`,
      [healed, req.member.id]
    );
    await client.query("COMMIT");
    res.json({
      ok: true,
      cost,
      outpost: warOutpostPublic(upd.rows[0]),
      message: "Repaired +" + (healed - Number(o.hp)) + " HP"
    });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    console.error("WAR REPAIR:", e);
    res.status(500).json({ ok: false, error: e.message || "repair failed" });
  } finally {
    if (client) try { client.release(); } catch (_r) {}
  }
});


/* =========================================================

   PHASE 4 — ALLIANCE (create · join · leave · donate · hall)
========================================================= */
async function ensureAllianceTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS alliances (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      tag TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      leader_id BIGINT NOT NULL REFERENCES members(id),
      hall_level INT NOT NULL DEFAULT 1,
      gold BIGINT NOT NULL DEFAULT 0,
      elixir BIGINT NOT NULL DEFAULT 0,
      max_members INT NOT NULL DEFAULT 15,
      is_open BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_alliances_tag_lower ON alliances (LOWER(tag));
    CREATE UNIQUE INDEX IF NOT EXISTS idx_alliances_name_lower ON alliances (LOWER(name));
    CREATE TABLE IF NOT EXISTS alliance_members (
      alliance_id BIGINT NOT NULL REFERENCES alliances(id) ON DELETE CASCADE,
      member_id BIGINT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member',
      donated_gold BIGINT NOT NULL DEFAULT 0,
      donated_elixir BIGINT NOT NULL DEFAULT 0,
      joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (member_id)
    );
    CREATE INDEX IF NOT EXISTS idx_alliance_members_aid ON alliance_members(alliance_id);
  `);
}

function alliancePublic(a, extra) {
  return Object.assign({
    id: a.id,
    name: a.name,
    tag: a.tag,
    description: a.description || "",
    hallLevel: a.hall_level,
    gold: Number(a.gold) || 0,
    elixir: Number(a.elixir) || 0,
    maxMembers: a.max_members,
    isOpen: !!a.is_open,
    leaderId: a.leader_id,
    memberCount: a.member_count != null ? Number(a.member_count) : undefined
  }, extra || {});
}

app.get("/api/alliance/mine", requireAuth, async (req, res) => {
  try {
    await ensureAllianceTables();
    const am = await pool.query(
      `SELECT am.*, a.name, a.tag, a.description, a.leader_id, a.hall_level, a.gold, a.elixir,
              a.max_members, a.is_open,
              (SELECT COUNT(*)::int FROM alliance_members x WHERE x.alliance_id = a.id) AS member_count,
              m.username AS leader_username
       FROM alliance_members am
       JOIN alliances a ON a.id = am.alliance_id
       JOIN members m ON m.id = a.leader_id
       WHERE am.member_id = $1`,
      [req.member.id]
    );
    if (!am.rows.length) {
      return res.json({ ok: true, alliance: null, role: null });
    }
    const row = am.rows[0];
    const members = await pool.query(
      `SELECT am.member_id, am.role, am.donated_gold, am.donated_elixir, am.joined_at, m.username
       FROM alliance_members am
       JOIN members m ON m.id = am.member_id
       WHERE am.alliance_id = $1
       ORDER BY CASE am.role WHEN 'leader' THEN 0 WHEN 'officer' THEN 1 ELSE 2 END, am.joined_at ASC`,
      [row.alliance_id]
    );
    res.json({
      ok: true,
      role: row.role,
      alliance: alliancePublic(row, {
        leaderUsername: row.leader_username,
        memberCount: row.member_count
      }),
      members: members.rows.map((m) => ({
        memberId: m.member_id,
        username: m.username,
        role: m.role,
        donatedGold: Number(m.donated_gold) || 0,
        donatedElixir: Number(m.donated_elixir) || 0
      }))
    });
  } catch (e) {
    console.error("ALLIANCE MINE:", e);
    res.status(500).json({ ok: false, error: e.message || "failed" });
  }
});

app.get("/api/alliance/list", requireAuth, async (req, res) => {
  try {
    await ensureAllianceTables();
    const q = String(req.query.q || "").trim();
    const rows = await pool.query(
      `SELECT a.*,
              (SELECT COUNT(*)::int FROM alliance_members x WHERE x.alliance_id = a.id) AS member_count,
              m.username AS leader_username
       FROM alliances a
       JOIN members m ON m.id = a.leader_id
       WHERE a.is_open = TRUE
         AND ($1 = '' OR a.name ILIKE $2 OR a.tag ILIKE $2)
       ORDER BY a.hall_level DESC, member_count DESC, a.created_at ASC
       LIMIT 30`,
      [q, "%" + q + "%"]
    );
    res.json({
      ok: true,
      alliances: rows.rows.map((a) => alliancePublic(a, {
        leaderUsername: a.leader_username,
        memberCount: a.member_count
      }))
    });
  } catch (e) {
    console.error("ALLIANCE LIST:", e);
    res.status(500).json({ ok: false, error: e.message || "failed" });
  }
});

app.post("/api/alliance/create", requireAuth, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await ensureAllianceTables();
    let name = String(req.body?.name || "").trim().slice(0, 24);
    let tag = String(req.body?.tag || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5);
    const description = String(req.body?.description || "").trim().slice(0, 120);
    if (name.length < 3) return res.status(400).json({ ok: false, error: "Alliance name min 3 chars." });
    if (tag.length < 2) return res.status(400).json({ ok: false, error: "Tag 2–5 letters/numbers." });

    await client.query("BEGIN");
    const existing = await client.query(
      `SELECT alliance_id FROM alliance_members WHERE member_id = $1`,
      [req.member.id]
    );
    if (existing.rows.length) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Leave your current alliance before creating one." });
    }
    const ins = await client.query(
      `INSERT INTO alliances (name, tag, description, leader_id)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [name, tag, description, req.member.id]
    );
    const a = ins.rows[0];
    await client.query(
      `INSERT INTO alliance_members (alliance_id, member_id, role)
       VALUES ($1, $2, 'leader')`,
      [a.id, req.member.id]
    );
    await client.query("COMMIT");
    try { await bumpMission(req.member.id, "alliance", 1); } catch (_) {}
    res.json({
      ok: true,
      alliance: alliancePublic(a, { memberCount: 1, leaderUsername: req.member.username }),
      message: "Alliance [" + tag + "] " + name + " created! You are Leader."
    });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    if (String(e.message || "").includes("idx_alliances_tag") || String(e.code) === "23505") {
      return res.status(400).json({ ok: false, error: "Name or tag already taken." });
    }
    console.error("ALLIANCE CREATE:", e);
    res.status(500).json({ ok: false, error: e.message || "create failed" });
  } finally {
    if (client) try { client.release(); } catch (_r) {}
  }
});

app.post("/api/alliance/join", requireAuth, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await ensureAllianceTables();
    const allianceId = Number(req.body?.allianceId);
    if (!allianceId) return res.status(400).json({ ok: false, error: "Pick an alliance." });

    await client.query("BEGIN");
    const mine = await client.query(
      `SELECT alliance_id FROM alliance_members WHERE member_id = $1`,
      [req.member.id]
    );
    if (mine.rows.length) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Already in an alliance. Leave first." });
    }
    const a = await client.query(
      `SELECT a.*, (SELECT COUNT(*)::int FROM alliance_members x WHERE x.alliance_id = a.id) AS member_count
       FROM alliances a WHERE a.id = $1 FOR UPDATE`,
      [allianceId]
    );
    if (!a.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, error: "Alliance not found." });
    }
    const row = a.rows[0];
    if (!row.is_open) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Alliance is closed to new members." });
    }
    if (Number(row.member_count) >= Number(row.max_members)) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Alliance is full." });
    }
    await client.query(
      `INSERT INTO alliance_members (alliance_id, member_id, role) VALUES ($1, $2, 'member')`,
      [allianceId, req.member.id]
    );
    await client.query("COMMIT");
    try { await bumpMission(req.member.id, "alliance", 1); } catch (_) {}
    res.json({
      ok: true,
      message: "Joined [" + row.tag + "] " + row.name + "!"
    });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    console.error("ALLIANCE JOIN:", e);
    res.status(500).json({ ok: false, error: e.message || "join failed" });
  } finally {
    if (client) try { client.release(); } catch (_r) {}
  }
});

app.post("/api/alliance/leave", requireAuth, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await ensureAllianceTables();
    await client.query("BEGIN");
    const mine = await client.query(
      `SELECT am.*, a.leader_id, a.name, a.tag
       FROM alliance_members am
       JOIN alliances a ON a.id = am.alliance_id
       WHERE am.member_id = $1 FOR UPDATE`,
      [req.member.id]
    );
    if (!mine.rows.length) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "You are not in an alliance." });
    }
    const row = mine.rows[0];
    if (row.role === "leader" || Number(row.leader_id) === Number(req.member.id)) {
      const others = await client.query(
        `SELECT member_id FROM alliance_members
         WHERE alliance_id = $1 AND member_id <> $2
         ORDER BY joined_at ASC LIMIT 1`,
        [row.alliance_id, req.member.id]
      );
      if (others.rows.length) {
        // transfer leadership
        await client.query(
          `UPDATE alliance_members SET role = 'leader' WHERE member_id = $1`,
          [others.rows[0].member_id]
        );
        await client.query(
          `UPDATE alliances SET leader_id = $1, updated_at = NOW() WHERE id = $2`,
          [others.rows[0].member_id, row.alliance_id]
        );
      } else {
        // disband
        await client.query(`DELETE FROM alliances WHERE id = $1`, [row.alliance_id]);
        await client.query("COMMIT");
        return res.json({ ok: true, message: "Alliance disbanded (you were the last member)." });
      }
    }
    await client.query(
      `DELETE FROM alliance_members WHERE member_id = $1`,
      [req.member.id]
    );
    await client.query("COMMIT");
    res.json({ ok: true, message: "Left alliance [" + row.tag + "]." });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    console.error("ALLIANCE LEAVE:", e);
    res.status(500).json({ ok: false, error: e.message || "leave failed" });
  } finally {
    if (client) try { client.release(); } catch (_r) {}
  }
});

app.post("/api/alliance/donate", requireAuth, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await ensureAllianceTables();
    const gold = Math.max(0, Math.floor(Number(req.body?.gold) || 0));
    const elixir = Math.max(0, Math.floor(Number(req.body?.elixir) || 0));
    if (gold + elixir <= 0) {
      return res.status(400).json({ ok: false, error: "Donate some Gold or Elixir." });
    }
    await ensureWarTables();
    await client.query("BEGIN");
    const am = await client.query(
      `SELECT * FROM alliance_members WHERE member_id = $1 FOR UPDATE`,
      [req.member.id]
    );
    if (!am.rows.length) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Join an alliance first." });
    }
    const o = await getOrCreateOutpost(req.member.id, client);
    if (Number(o.gold) < gold || Number(o.elixir) < elixir) {
      await client.query("ROLLBACK");
      return res.status(400).json({ ok: false, error: "Not enough personal Gold/Elixir." });
    }
    await client.query(
      `UPDATE war_outposts SET gold = gold - $1, elixir = elixir - $2, updated_at = NOW()
       WHERE member_id = $3`,
      [gold, elixir, req.member.id]
    );
    await client.query(
      `UPDATE alliances SET gold = gold + $1, elixir = elixir + $2, updated_at = NOW()
       WHERE id = $3`,
      [gold, elixir, am.rows[0].alliance_id]
    );
    await client.query(
      `UPDATE alliance_members
       SET donated_gold = donated_gold + $1, donated_elixir = donated_elixir + $2
       WHERE member_id = $3`,
      [gold, elixir, req.member.id]
    );
    // Hall level-up every 500 combined resources
    await client.query(
      `UPDATE alliances
       SET hall_level = LEAST(20, 1 + FLOOR((gold + elixir) / 500)::int)
       WHERE id = $1`,
      [am.rows[0].alliance_id]
    );
    await client.query("COMMIT");
    res.json({ ok: true, message: "Donated " + gold + "G + " + elixir + "E to Alliance Hall." });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    console.error("ALLIANCE DONATE:", e);
    res.status(500).json({ ok: false, error: e.message || "donate failed" });
  } finally {
    if (client) try { client.release(); } catch (_r) {}
  }
});


/* =========================================================
START SERVER
========================================================= */

async function startServer() {
  try {
    await initializeDatabase();
    await seedPetsIfNeeded();
    try { await ensureWarTables(); } catch (e) { console.warn("ensureWarTables:", e.message); }
    await bootstrapDeveloperCredit();

    app.listen(
      PORT,
      "0.0.0.0",
      () => {
        console.log(
          "=================================================="
        );

        console.log(
          "AMT TESTNET BACKEND ONLINE"
        );

        console.log(
          `Port: ${PORT}`
        );

        console.log(
          "Environment: TESTNET"
        );

        console.log(
          "Network: Pi Testnet"
        );

        console.log(
          "Version: 2.5.2"
        );

        console.log(
          `Mining rate: ${AMT_MINING_RATE} AMT/hour`
        );

        console.log(
          `Airdrop: ${AIRDROP_AMOUNT_AMT} AMT`
        );

        console.log(
          `Daily Spin: ${SPIN_MAX_PER_DAY}/day · prizes ${SPIN_PRIZES.join("/")}`
        );

        console.log(
          "Staking: ENABLED"
        );

        console.log(
          "30D: 5%"
        );

        console.log(
          "90D: 10%"
        );

        console.log(
          "180D: 15%"
        );

        console.log(
          "Legacy login compatibility: ENABLED"
        );

        console.log(
          "Pi wallet address response: ENABLED"
        );

        console.log(
          "=================================================="
        );
      }
    );

  } catch (error) {
    console.error(
      "SERVER START FAILED:",
      error
    );

    process.exit(1);
  }
}

startServer();