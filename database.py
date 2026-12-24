import hashlib
import hmac
import os
import secrets
import sqlite3
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DB_PATH = os.path.join(BASE_DIR, "data", "kru_narin_cash.db")


def _resolve_db_path() -> str:
    if os.environ.get("DATABASE_PATH"):
        return os.environ["DATABASE_PATH"]
    # Automatically persist SQLite when a Railway Volume is attached (e.g. /data)
    railway_vol = os.environ.get("RAILWAY_VOLUME_MOUNT_PATH")
    if railway_vol:
        return os.path.join(railway_vol, "kru_narin_cash.db")
    return DEFAULT_DB_PATH


DB_PATH = _resolve_db_path()

PBKDF2_ITERATIONS = 120_000


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        algo, iter_str, salt_hex, hash_hex = stored_hash.split("$")
        if algo != "pbkdf2_sha256":
            return False
        iterations = int(iter_str)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(hash_hex)
        computed = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
        return hmac.compare_digest(computed, expected)
    except Exception:
        return False


def parse_amount_to_satang(raw_amount) -> int:
    """Parse a baht amount (number or string) strictly into positive integer satang."""
    if raw_amount is None or isinstance(raw_amount, bool):
        raise ValueError("กรุณาระบุจำนวนเงินที่ถูกต้อง")
    try:
        dec = Decimal(str(raw_amount).strip().replace(",", ""))
    except (InvalidOperation, ValueError):
        raise ValueError("รูปแบบจำนวนเงินไม่ถูกต้อง")
    if not dec.is_finite():
        raise ValueError("จำนวนเงินไม่ถูกต้อง")
    # Limit to 2 decimal places
    quantized = dec.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    if quantized != dec:
        raise ValueError("กรุณาระบุจำนวนเงินไม่เกินทศนิยม 2 ตำแหน่ง")
    satang = int(quantized * 100)
    if satang <= 0:
        raise ValueError("จำนวนเงินต้องมากกว่า 0 บาท")
    if satang > 100_000_000_00:  # 100,000,000 THB max per transaction
        raise ValueError("จำนวนเงินเกินวงเงินสูงสุดต่อรายการ")
    return satang


def parse_non_negative_satang(raw_amount) -> int:
    if raw_amount is None or str(raw_amount).strip() == "":
        return 0
    if isinstance(raw_amount, bool):
        raise ValueError("จำนวนเงินเริ่มต้นไม่ถูกต้อง")
    try:
        dec = Decimal(str(raw_amount).strip().replace(",", ""))
    except (InvalidOperation, ValueError):
        raise ValueError("จำนวนเงินเริ่มต้นไม่ถูกต้อง")
    if not dec.is_finite():
        raise ValueError("จำนวนเงินเริ่มต้นไม่ถูกต้อง")
    quantized = dec.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    if quantized != dec:
        raise ValueError("กรุณาระบุจำนวนเงินไม่เกินทศนิยม 2 ตำแหน่ง")
    satang = int(quantized * 100)
    if satang < 0:
        raise ValueError("ยอดเงินเริ่มต้นต้องไม่ติดลบ")
    if satang > 100_000_000_00:
        raise ValueError("ยอดเงินเริ่มต้นสูงเกินกำหนด")
    return satang


def satang_to_baht(satang: int) -> float:
    return round(satang / 100.0, 2)


def get_connection() -> sqlite3.Connection:
    os.makedirs(os.path.dirname(os.path.abspath(DB_PATH)), exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=10.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    conn.execute("PRAGMA busy_timeout=5000;")
    return conn


def _generate_next_account_code(conn: sqlite3.Connection) -> str:
    row = conn.execute(
        "SELECT account_code FROM users WHERE account_code LIKE 'KNC-%' ORDER BY id DESC LIMIT 1"
    ).fetchone()
    next_num = 1001
    if row:
        try:
            num = int(row["account_code"].split("-")[1])
            next_num = max(1001, num + 1)
        except Exception:
            next_num = 1001
    while True:
        candidate = f"KNC-{next_num:04d}"
        exists = conn.execute("SELECT 1 FROM users WHERE account_code = ?", (candidate,)).fetchone()
        if not exists:
            return candidate
        next_num += 1


def _generate_ref_code(conn: sqlite3.Connection) -> str:
    date_part = datetime.now(timezone.utc).strftime("%Y%m%d")
    for _ in range(10):
        rand_part = secrets.token_hex(3).upper()
        ref = f"KNC{date_part}-{rand_part}"
        if not conn.execute("SELECT 1 FROM transactions WHERE ref_code = ?", (ref,)).fetchone():
            return ref
    return f"KNC{date_part}-{secrets.token_hex(5).upper()}"


def serialize_user(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "username": row["username"],
        "display_name": row["display_name"],
        "account_code": row["account_code"],
        "qr_payload": f"KNC:{row['account_code']}",
        "role": row["role"],
        "balance": satang_to_baht(row["balance_satang"]),
        "balance_satang": row["balance_satang"],
        "is_active": bool(row["is_active"]),
        "created_at": row["created_at"],
    }


def serialize_transaction(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "ref_code": row["ref_code"],
        "tx_type": row["tx_type"],
        "from_user_id": row["from_user_id"],
        "from_name": row["from_name"],
        "from_code": row["from_code"],
        "to_user_id": row["to_user_id"],
        "to_name": row["to_name"],
        "to_code": row["to_code"],
        "amount": satang_to_baht(row["amount_satang"]),
        "amount_satang": row["amount_satang"],
        "from_balance_after": (
            satang_to_baht(row["from_balance_after"])
            if row["from_balance_after"] is not None
            else None
        ),
        "to_balance_after": (
            satang_to_baht(row["to_balance_after"])
            if row["to_balance_after"] is not None
            else None
        ),
        "note": row["note"] or "",
        "created_by": row["created_by"],
        "created_at": row["created_at"],
    }


def init_db() -> None:
    conn = get_connection()
    try:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                display_name TEXT NOT NULL,
                account_code TEXT NOT NULL UNIQUE,
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
                balance_satang INTEGER NOT NULL DEFAULT 0 CHECK (balance_satang >= 0),
                is_active INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS transactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ref_code TEXT NOT NULL UNIQUE,
                tx_type TEXT NOT NULL CHECK (tx_type IN ('transfer', 'topup', 'deduct')),
                from_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
                from_name TEXT,
                from_code TEXT,
                to_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
                to_name TEXT,
                to_code TEXT,
                amount_satang INTEGER NOT NULL CHECK (amount_satang > 0),
                from_balance_after INTEGER,
                to_balance_after INTEGER,
                note TEXT DEFAULT '',
                created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_tx_from ON transactions(from_user_id, created_at DESC)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_tx_to ON transactions(to_user_id, created_at DESC)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_tx_created ON transactions(created_at DESC)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_users_code ON users(account_code)")

        # Seed default accounts only when database is completely empty
        count = conn.execute("SELECT COUNT(*) AS cnt FROM users").fetchone()["cnt"]
        if count == 0:
            now = utc_now_iso()
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                INSERT INTO users (username, display_name, account_code, password_hash, role, balance_satang, is_active, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 1, ?)
                """,
                ("admin", "ผู้ดูแลระบบ (Admin)", "KNC-0001", hash_password("admin1234"), "admin", 0, now),
            )
            admin_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]

            # Demo accounts so the system can be tested immediately
            conn.execute(
                """
                INSERT INTO users (username, display_name, account_code, password_hash, role, balance_satang, is_active, created_at)
                VALUES (?, ?, ?, ?, 'user', ?, 1, ?)
                """,
                ("student01", "นักเรียนทดสอบ 01", "KNC-1001", hash_password("1234"), 50000, now),
            )
            student_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]

            conn.execute(
                """
                INSERT INTO users (username, display_name, account_code, password_hash, role, balance_satang, is_active, created_at)
                VALUES (?, ?, ?, ?, 'user', ?, 1, ?)
                """,
                ("shop01", "ร้านค้าสหกรณ์ 01", "KNC-1002", hash_password("1234"), 0, now),
            )

            # Initial top-up record for student01
            ref = _generate_ref_code(conn)
            conn.execute(
                """
                INSERT INTO transactions (
                    ref_code, tx_type, from_user_id, from_name, from_code,
                    to_user_id, to_name, to_code, amount_satang,
                    from_balance_after, to_balance_after, note, created_by, created_at
                ) VALUES (?, 'topup', NULL, 'ผู้ดูแลระบบ (Admin)', 'ADMIN', ?, ?, ?, ?, NULL, ?, ?, ?, ?)
                """,
                (ref, student_id, "นักเรียนทดสอบ 01", "KNC-1001", 50000, 50000, "ยอดเงินเริ่มต้นสำหรับทดสอบระบบ", admin_id, now),
            )
            conn.execute("COMMIT")
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


def create_user(
    username: str,
    password: str,
    display_name: str,
    role: str = "user",
    initial_balance_satang: int = 0,
    created_by_admin_id: int | None = None,
    created_by_admin_name: str = "ผู้ดูแลระบบ (Admin)",
) -> dict:
    username = username.strip()
    display_name = display_name.strip()
    if len(username) < 3 or len(username) > 32:
        raise ValueError("ชื่อผู้ใช้ (Username) ต้องมีความยาว 3-32 ตัวอักษร")
    if not all(c.isalnum() or c in "._-" for c in username):
        raise ValueError("ชื่อผู้ใช้ใช้ได้เฉพาะตัวอักษรภาษาอังกฤษ ตัวเลข และ . _ -")
    if len(password) < 4:
        raise ValueError("รหัสผ่านต้องมีอย่างน้อย 4 ตัวอักษร")
    if not display_name or len(display_name) > 80:
        raise ValueError("กรุณาระบุชื่อ-นามสกุล หรือชื่อร้านค้า (ไม่เกิน 80 ตัวอักษร)")
    if role not in ("user", "admin"):
        raise ValueError("บทบาทผู้ใช้งานไม่ถูกต้อง")

    conn = get_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        existing = conn.execute("SELECT id FROM users WHERE username = ?", (username,)).fetchone()
        if existing:
            raise ValueError(f"ชื่อผู้ใช้ '{username}' ถูกใช้งานแล้ว")

        account_code = _generate_next_account_code(conn)
        now = utc_now_iso()
        conn.execute(
            """
            INSERT INTO users (username, display_name, account_code, password_hash, role, balance_satang, is_active, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 1, ?)
            """,
            (username, display_name, account_code, hash_password(password), role, initial_balance_satang, now),
        )
        new_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]

        if initial_balance_satang > 0:
            ref = _generate_ref_code(conn)
            conn.execute(
                """
                INSERT INTO transactions (
                    ref_code, tx_type, from_user_id, from_name, from_code,
                    to_user_id, to_name, to_code, amount_satang,
                    from_balance_after, to_balance_after, note, created_by, created_at
                ) VALUES (?, 'topup', NULL, ?, 'ADMIN', ?, ?, ?, ?, NULL, ?, ?, ?, ?)
                """,
                (
                    ref,
                    created_by_admin_name,
                    new_id,
                    display_name,
                    account_code,
                    initial_balance_satang,
                    initial_balance_satang,
                    "ยอดเงินเริ่มต้นตอนสร้างบัญชี",
                    created_by_admin_id,
                    now,
                ),
            )

        user_row = conn.execute("SELECT * FROM users WHERE id = ?", (new_id,)).fetchone()
        conn.execute("COMMIT")
        return serialize_user(user_row)
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


def adjust_user_balance(
    target_user_id: int,
    action: str,
    amount_satang: int,
    note: str,
    admin_user: dict,
) -> tuple[dict, dict]:
    if action not in ("topup", "deduct"):
        raise ValueError("ประเภทรายการไม่ถูกต้อง")
    if amount_satang <= 0:
        raise ValueError("จำนวนเงินต้องมากกว่า 0 บาท")
    note = (note or "").strip()[:120]

    conn = get_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        target = conn.execute("SELECT * FROM users WHERE id = ?", (target_user_id,)).fetchone()
        if not target:
            raise LookupError("ไม่พบผู้ใช้งานที่ระบุ")

        if action == "topup":
            new_balance = target["balance_satang"] + amount_satang
            conn.execute("UPDATE users SET balance_satang = ? WHERE id = ?", (new_balance, target_user_id))
            ref = _generate_ref_code(conn)
            now = utc_now_iso()
            conn.execute(
                """
                INSERT INTO transactions (
                    ref_code, tx_type, from_user_id, from_name, from_code,
                    to_user_id, to_name, to_code, amount_satang,
                    from_balance_after, to_balance_after, note, created_by, created_at
                ) VALUES (?, 'topup', NULL, ?, 'ADMIN', ?, ?, ?, ?, NULL, ?, ?, ?, ?)
                """,
                (
                    ref,
                    admin_user["display_name"],
                    target["id"],
                    target["display_name"],
                    target["account_code"],
                    amount_satang,
                    new_balance,
                    note or "เติมเงินโดยผู้ดูแลระบบ",
                    admin_user["id"],
                    now,
                ),
            )
        else:
            if target["balance_satang"] < amount_satang:
                raise ValueError(
                    f"ยอดเงินคงเหลือไม่พอสำหรับการหักยอด (คงเหลือ {satang_to_baht(target['balance_satang']):,.2f} บาท)"
                )
            new_balance = target["balance_satang"] - amount_satang
            conn.execute("UPDATE users SET balance_satang = ? WHERE id = ?", (new_balance, target_user_id))
            ref = _generate_ref_code(conn)
            now = utc_now_iso()
            conn.execute(
                """
                INSERT INTO transactions (
                    ref_code, tx_type, from_user_id, from_name, from_code,
                    to_user_id, to_name, to_code, amount_satang,
                    from_balance_after, to_balance_after, note, created_by, created_at
                ) VALUES (?, 'deduct', ?, ?, ?, NULL, ?, 'ADMIN', ?, ?, NULL, ?, ?, ?)
                """,
                (
                    ref,
                    target["id"],
                    target["display_name"],
                    target["account_code"],
                    admin_user["display_name"],
                    amount_satang,
                    new_balance,
                    note or "ปรับลดยอดเงินโดยผู้ดูแลระบบ",
                    admin_user["id"],
                    now,
                ),
            )

        updated_user = conn.execute("SELECT * FROM users WHERE id = ?", (target_user_id,)).fetchone()
        tx_row = conn.execute("SELECT * FROM transactions WHERE ref_code = ?", (ref,)).fetchone()
        conn.execute("COMMIT")
        return serialize_user(updated_user), serialize_transaction(tx_row)
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


def normalize_account_query(raw_query: str) -> str:
    q = (raw_query or "").strip()
    if q.upper().startswith("KNC:"):
        q = q[4:].strip()
    return q


def find_user_by_code_or_username(conn: sqlite3.Connection, raw_query: str) -> sqlite3.Row | None:
    q = normalize_account_query(raw_query)
    if not q:
        return None
    row = conn.execute(
        "SELECT * FROM users WHERE UPPER(account_code) = UPPER(?) OR LOWER(username) = LOWER(?)",
        (q, q),
    ).fetchone()
    return row


def execute_qr_transfer(
    payer_user_id: int,
    recipient_query: str,
    amount_satang: int,
    note: str = "",
) -> tuple[dict, dict]:
    if amount_satang <= 0:
        raise ValueError("จำนวนเงินต้องมากกว่า 0 บาท")
    note = (note or "").strip()[:120]

    conn = get_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        payer = conn.execute("SELECT * FROM users WHERE id = ?", (payer_user_id,)).fetchone()
        if not payer or not payer["is_active"]:
            raise ValueError("บัญชีผู้จ่ายไม่สามารถทำรายการได้")

        recipient = find_user_by_code_or_username(conn, recipient_query)
        if not recipient:
            raise LookupError("ไม่พบบัญชีผู้รับจาก QR Code นี้")
        if not recipient["is_active"]:
            raise ValueError("บัญชีผู้รับถูกระงับการใช้งานชั่วคราว")
        if recipient["id"] == payer["id"]:
            raise ValueError("ไม่สามารถสแกนจ่ายเงินเข้าบัญชีของตัวเองได้")

        if payer["balance_satang"] < amount_satang:
            raise ValueError(
                f"ยอดเงินคงเหลือไม่เพียงพอ (คงเหลือ {satang_to_baht(payer['balance_satang']):,.2f} บาท)"
            )

        new_payer_balance = payer["balance_satang"] - amount_satang
        new_recipient_balance = recipient["balance_satang"] + amount_satang

        conn.execute("UPDATE users SET balance_satang = ? WHERE id = ?", (new_payer_balance, payer["id"]))
        conn.execute("UPDATE users SET balance_satang = ? WHERE id = ?", (new_recipient_balance, recipient["id"]))

        ref = _generate_ref_code(conn)
        now = utc_now_iso()
        conn.execute(
            """
            INSERT INTO transactions (
                ref_code, tx_type, from_user_id, from_name, from_code,
                to_user_id, to_name, to_code, amount_satang,
                from_balance_after, to_balance_after, note, created_by, created_at
            ) VALUES (?, 'transfer', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                ref,
                payer["id"],
                payer["display_name"],
                payer["account_code"],
                recipient["id"],
                recipient["display_name"],
                recipient["account_code"],
                amount_satang,
                new_payer_balance,
                new_recipient_balance,
                note or "ชำระเงินผ่าน QR Code",
                payer["id"],
                now,
            ),
        )

        updated_payer = conn.execute("SELECT * FROM users WHERE id = ?", (payer["id"],)).fetchone()
        tx_row = conn.execute("SELECT * FROM transactions WHERE ref_code = ?", (ref,)).fetchone()
        conn.execute("COMMIT")
        return serialize_user(updated_payer), serialize_transaction(tx_row)
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()
