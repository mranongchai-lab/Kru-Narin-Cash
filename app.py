import csv
import io
import os
import secrets
import socket
from functools import wraps

from flask import Flask, Response, jsonify, render_template, request, session
from werkzeug.middleware.proxy_fix import ProxyFix

import database as db

app = Flask(__name__)
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1, x_prefix=1)

# Persist secret key alongside SQLite DB (supports Railway Volumes automatically)
SECRET_KEY_PATH = os.path.join(os.path.dirname(os.path.abspath(db.DB_PATH)), ".secret_key")


def load_or_create_secret_key() -> str:
    env_key = os.environ.get("SECRET_KEY")
    if env_key:
        return env_key
    os.makedirs(os.path.dirname(SECRET_KEY_PATH), exist_ok=True)
    if os.path.exists(SECRET_KEY_PATH):
        with open(SECRET_KEY_PATH, "r", encoding="utf-8") as f:
            key = f.read().strip()
            if key:
                return key
    key = secrets.token_hex(32)
    with open(SECRET_KEY_PATH, "w", encoding="utf-8") as f:
        f.write(key)
    return key


IS_PROD_HTTPS = bool(
    os.environ.get("RAILWAY_ENVIRONMENT")
    or os.environ.get("RAILWAY_PUBLIC_DOMAIN")
    or os.environ.get("RENDER")
    or os.environ.get("FORCE_HTTPS")
)

app.secret_key = load_or_create_secret_key()
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=IS_PROD_HTTPS,
    JSON_AS_ASCII=False,
)

db.init_db()


def get_current_user_row():
    user_id = session.get("user_id")
    if not user_id:
        return None
    conn = db.get_connection()
    try:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if not row or not row["is_active"]:
            session.clear()
            return None
        return row
    finally:
        conn.close()


def login_required(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        user_row = get_current_user_row()
        if not user_row:
            return jsonify({"error": "กรุณาเข้าสู่ระบบก่อนใช้งาน"}), 401
        return f(user_row, *args, **kwargs)

    return wrapper


def admin_required(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        user_row = get_current_user_row()
        if not user_row:
            return jsonify({"error": "กรุณาเข้าสู่ระบบก่อนใช้งาน"}), 401
        if user_row["role"] != "admin":
            return jsonify({"error": "เฉพาะผู้ดูแลระบบ (Admin) เท่านั้นที่ใช้งานส่วนนี้ได้"}), 403
        return f(user_row, *args, **kwargs)

    return wrapper


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/health")
def health():
    return jsonify({"status": "ok", "app": "Kru Narin Cash"})


# -------------------- Auth Endpoints --------------------


@app.route("/api/auth/login", methods=["POST"])
def api_login():
    data = request.get_json(silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""
    if not username or not password:
        return jsonify({"error": "กรุณากรอกชื่อผู้ใช้และรหัสผ่าน"}), 400

    conn = db.get_connection()
    try:
        row = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
        if not row or not db.verify_password(password, row["password_hash"]):
            return jsonify({"error": "ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง"}), 401
        if not row["is_active"]:
            return jsonify({"error": "บัญชีนี้ถูกระงับการใช้งาน กรุณาติดต่อแอดมิน"}), 403

        session.clear()
        session["user_id"] = row["id"]
        session["role"] = row["role"]
        return jsonify({"user": db.serialize_user(row)})
    finally:
        conn.close()


@app.route("/api/auth/logout", methods=["POST"])
def api_logout():
    session.clear()
    return jsonify({"ok": True})


@app.route("/api/auth/me", methods=["GET"])
def api_me():
    user_row = get_current_user_row()
    if not user_row:
        return jsonify({"user": None})
    return jsonify({"user": db.serialize_user(user_row)})


@app.route("/api/auth/change-password", methods=["POST"])
@login_required
def api_change_password(user_row):
    data = request.get_json(silent=True) or {}
    current_password = data.get("current_password") or ""
    new_password = data.get("new_password") or ""

    if not db.verify_password(current_password, user_row["password_hash"]):
        return jsonify({"error": "รหัสผ่านเดิมไม่ถูกต้อง"}), 400
    if len(new_password) < 4:
        return jsonify({"error": "รหัสผ่านใหม่ต้องมีอย่างน้อย 4 ตัวอักษร"}), 400

    conn = db.get_connection()
    try:
        conn.execute(
            "UPDATE users SET password_hash = ? WHERE id = ?",
            (db.hash_password(new_password), user_row["id"]),
        )
        return jsonify({"ok": True, "message": "เปลี่ยนรหัสผ่านเรียบร้อยแล้ว"})
    finally:
        conn.close()


# -------------------- Wallet & QR Payment Endpoints --------------------


@app.route("/api/wallet/summary", methods=["GET"])
@login_required
def api_wallet_summary(user_row):
    conn = db.get_connection()
    try:
        tx_rows = conn.execute(
            """
            SELECT * FROM transactions
            WHERE from_user_id = ? OR to_user_id = ?
            ORDER BY id DESC
            LIMIT 50
            """,
            (user_row["id"], user_row["id"]),
        ).fetchall()
        transactions = [db.serialize_transaction(r) for r in tx_rows]
        return jsonify(
            {
                "user": db.serialize_user(user_row),
                "transactions": transactions,
            }
        )
    finally:
        conn.close()


@app.route("/api/users/lookup", methods=["GET"])
@login_required
def api_lookup_user(user_row):
    raw_q = request.args.get("q", "").strip()
    if not raw_q:
        return jsonify({"error": "กรุณาระบุ QR Code หรือรหัสบัญชีปลายทาง"}), 400

    conn = db.get_connection()
    try:
        target = db.find_user_by_code_or_username(conn, raw_q)
        if not target:
            return jsonify({"error": "ไม่พบบัญชีผู้รับจาก QR Code หรือรหัสนี้"}), 404
        if not target["is_active"]:
            return jsonify({"error": "บัญชีผู้รับถูกระงับการใช้งานชั่วคราว"}), 400
        if target["id"] == user_row["id"]:
            return jsonify({"error": "นี่คือ QR Code บัญชีของคุณเอง ไม่สามารถโอนเข้าบัญชีตัวเองได้"}), 400

        return jsonify(
            {
                "recipient": {
                    "id": target["id"],
                    "username": target["username"],
                    "display_name": target["display_name"],
                    "account_code": target["account_code"],
                    "role": target["role"],
                }
            }
        )
    finally:
        conn.close()


@app.route("/api/transfer", methods=["POST"])
@login_required
def api_transfer(user_row):
    data = request.get_json(silent=True) or {}
    recipient_code = (data.get("recipient_code") or "").strip()
    note = (data.get("note") or "").strip()

    if not recipient_code:
        return jsonify({"error": "ไม่พบข้อมูลบัญชีผู้รับ"}), 400

    try:
        amount_satang = db.parse_amount_to_satang(data.get("amount"))
        updated_user, tx = db.execute_qr_transfer(
            payer_user_id=user_row["id"],
            recipient_query=recipient_code,
            amount_satang=amount_satang,
            note=note,
        )
        return jsonify({"user": updated_user, "transaction": tx}), 200
    except LookupError as e:
        return jsonify({"error": str(e)}), 404
    except ValueError as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/transactions/<ref_code>", methods=["GET"])
@login_required
def api_get_transaction(user_row, ref_code):
    conn = db.get_connection()
    try:
        row = conn.execute("SELECT * FROM transactions WHERE ref_code = ?", (ref_code,)).fetchone()
        if not row:
            return jsonify({"error": "ไม่พบรายการธุรกรรมนี้"}), 404
        if (
            user_row["role"] != "admin"
            and row["from_user_id"] != user_row["id"]
            and row["to_user_id"] != user_row["id"]
        ):
            return jsonify({"error": "คุณไม่มีสิทธิ์ดูรายการนี้"}), 403
        return jsonify({"transaction": db.serialize_transaction(row)})
    finally:
        conn.close()


# -------------------- Admin Endpoints --------------------


@app.route("/api/admin/overview", methods=["GET"])
@admin_required
def api_admin_overview(admin_row):
    conn = db.get_connection()
    try:
        user_stats = conn.execute(
            """
            SELECT
                COUNT(*) AS total_users,
                SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS active_users,
                SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END) AS member_users,
                COALESCE(SUM(balance_satang), 0) AS total_balance_satang
            FROM users
            """
        ).fetchone()

        tx_stats = conn.execute(
            """
            SELECT
                COUNT(*) AS total_transactions,
                COALESCE(SUM(CASE WHEN tx_type = 'transfer' THEN amount_satang ELSE 0 END), 0) AS transfer_volume_satang,
                COALESCE(SUM(CASE WHEN tx_type = 'topup' THEN amount_satang ELSE 0 END), 0) AS topup_volume_satang,
                SUM(CASE WHEN tx_type = 'transfer' THEN 1 ELSE 0 END) AS transfer_count
            FROM transactions
            """
        ).fetchone()

        return jsonify(
            {
                "stats": {
                    "total_users": user_stats["total_users"] or 0,
                    "active_users": user_stats["active_users"] or 0,
                    "member_users": user_stats["member_users"] or 0,
                    "total_balance": db.satang_to_baht(user_stats["total_balance_satang"] or 0),
                    "total_transactions": tx_stats["total_transactions"] or 0,
                    "transfer_count": tx_stats["transfer_count"] or 0,
                    "transfer_volume": db.satang_to_baht(tx_stats["transfer_volume_satang"] or 0),
                    "topup_volume": db.satang_to_baht(tx_stats["topup_volume_satang"] or 0),
                }
            }
        )
    finally:
        conn.close()


@app.route("/api/admin/users", methods=["GET"])
@admin_required
def api_admin_list_users(admin_row):
    search = (request.args.get("search") or "").strip()
    conn = db.get_connection()
    try:
        if search:
            like = f"%{search}%"
            rows = conn.execute(
                """
                SELECT * FROM users
                WHERE username LIKE ? OR display_name LIKE ? OR account_code LIKE ?
                ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, id DESC
                """,
                (like, like, like),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT * FROM users
                ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, id DESC
                """
            ).fetchall()
        return jsonify({"users": [db.serialize_user(r) for r in rows]})
    finally:
        conn.close()


@app.route("/api/admin/users", methods=["POST"])
@admin_required
def api_admin_create_user(admin_row):
    data = request.get_json(silent=True) or {}
    try:
        initial_satang = db.parse_non_negative_satang(data.get("initial_balance", 0))
        user = db.create_user(
            username=data.get("username") or "",
            password=data.get("password") or "",
            display_name=data.get("display_name") or "",
            role=(data.get("role") or "user").strip(),
            initial_balance_satang=initial_satang,
            created_by_admin_id=admin_row["id"],
            created_by_admin_name=admin_row["display_name"],
        )
        return jsonify({"user": user}), 201
    except ValueError as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/admin/users/<int:user_id>", methods=["PUT"])
@admin_required
def api_admin_update_user(admin_row, user_id):
    data = request.get_json(silent=True) or {}
    conn = db.get_connection()
    try:
        target = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if not target:
            return jsonify({"error": "ไม่พบผู้ใช้งานที่ต้องการแก้ไข"}), 404

        display_name = (data.get("display_name") if data.get("display_name") is not None else target["display_name"]).strip()
        if not display_name or len(display_name) > 80:
            return jsonify({"error": "กรุณาระบุชื่อที่แสดงให้ถูกต้อง (1-80 ตัวอักษร)"}), 400

        role = (data.get("role") or target["role"]).strip()
        if role not in ("user", "admin"):
            return jsonify({"error": "บทบาทไม่ถูกต้อง"}), 400

        is_active = int(bool(data.get("is_active"))) if "is_active" in data else target["is_active"]

        # Protect against disabling or demoting self / last active admin
        if target["id"] == admin_row["id"] and (role != "admin" or not is_active):
            return jsonify({"error": "ไม่สามารถลดสิทธิ์หรือระงับบัญชีแอดมินของตัวเองได้"}), 400

        new_password = data.get("password")
        password_hash = target["password_hash"]
        if new_password is not None and str(new_password) != "":
            if len(str(new_password)) < 4:
                return jsonify({"error": "รหัสผ่านใหม่ต้องมีอย่างน้อย 4 ตัวอักษร"}), 400
            password_hash = db.hash_password(str(new_password))

        conn.execute(
            """
            UPDATE users
            SET display_name = ?, role = ?, is_active = ?, password_hash = ?
            WHERE id = ?
            """,
            (display_name, role, is_active, password_hash, user_id),
        )
        updated = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        return jsonify({"user": db.serialize_user(updated)})
    finally:
        conn.close()


@app.route("/api/admin/users/<int:user_id>", methods=["DELETE"])
@admin_required
def api_admin_delete_user(admin_row, user_id):
    if user_id == admin_row["id"]:
        return jsonify({"error": "ไม่สามารถลบบัญชีแอดมินที่กำลังใช้งานอยู่ได้"}), 400
    conn = db.get_connection()
    try:
        target = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if not target:
            return jsonify({"error": "ไม่พบผู้ใช้งานที่ต้องการลบ"}), 404
        conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
        return jsonify({"ok": True})
    finally:
        conn.close()


@app.route("/api/admin/users/<int:user_id>/balance", methods=["POST"])
@admin_required
def api_admin_adjust_balance(admin_row, user_id):
    data = request.get_json(silent=True) or {}
    action = (data.get("action") or "topup").strip()
    note = (data.get("note") or "").strip()
    try:
        amount_satang = db.parse_amount_to_satang(data.get("amount"))
        updated_user, tx = db.adjust_user_balance(
            target_user_id=user_id,
            action=action,
            amount_satang=amount_satang,
            note=note,
            admin_user=db.serialize_user(admin_row),
        )
        return jsonify({"user": updated_user, "transaction": tx})
    except LookupError as e:
        return jsonify({"error": str(e)}), 404
    except ValueError as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/admin/transactions", methods=["GET"])
@admin_required
def api_admin_transactions(admin_row):
    tx_type = (request.args.get("type") or "").strip()
    search = (request.args.get("search") or "").strip()
    limit = min(int(request.args.get("limit", 100)), 500)

    conn = db.get_connection()
    try:
        clauses = []
        params = []
        if tx_type in ("transfer", "topup", "deduct"):
            clauses.append("tx_type = ?")
            params.append(tx_type)
        if search:
            like = f"%{search}%"
            clauses.append(
                "(ref_code LIKE ? OR from_name LIKE ? OR from_code LIKE ? OR to_name LIKE ? OR to_code LIKE ? OR note LIKE ?)"
            )
            params.extend([like, like, like, like, like, like])

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(limit)
        rows = conn.execute(
            f"SELECT * FROM transactions {where_sql} ORDER BY id DESC LIMIT ?",
            params,
        ).fetchall()
        return jsonify({"transactions": [db.serialize_transaction(r) for r in rows]})
    finally:
        conn.close()


@app.route("/api/admin/transactions/export", methods=["GET"])
@admin_required
def api_admin_export_csv(admin_row):
    conn = db.get_connection()
    try:
        rows = conn.execute("SELECT * FROM transactions ORDER BY id DESC").fetchall()
        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow(
            [
                "เลขที่อ้างอิง",
                "ประเภท",
                "ผู้โอน/ต้นทาง",
                "รหัสต้นทาง",
                "ผู้รับ/ปลายทาง",
                "รหัสปลายทาง",
                "จำนวนเงิน (บาท)",
                "หมายเหตุ",
                "วันเวลา (UTC)",
            ]
        )
        type_labels = {"transfer": "โอนจ่าย QR", "topup": "แอดมินเติมเงิน", "deduct": "แอดมินหักเงิน"}
        for r in rows:
            writer.writerow(
                [
                    r["ref_code"],
                    type_labels.get(r["tx_type"], r["tx_type"]),
                    r["from_name"] or "",
                    r["from_code"] or "",
                    r["to_name"] or "",
                    r["to_code"] or "",
                    f"{db.satang_to_baht(r['amount_satang']):.2f}",
                    r["note"] or "",
                    r["created_at"],
                ]
            )
        csv_bytes = ("\ufeff" + output.getvalue()).encode("utf-8")
        return Response(
            csv_bytes,
            mimetype="text/csv; charset=utf-8",
            headers={"Content-Disposition": "attachment; filename=kru-narin-cash-transactions.csv"},
        )
    finally:
        conn.close()


def get_local_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    local_ip = get_local_ip()
    print("=" * 60)
    print("  Kru Narin Cash - QR Payment Simulation System")
    print("=" * 60)
    print(f"  Local URL : http://127.0.0.1:{port}")
    print(f"  Wi-Fi URL : http://{local_ip}:{port}")
    print("  Default Admin : admin / admin1234")
    print("  Demo Accounts : student01 / 1234 (500 THB), shop01 / 1234")
    print("=" * 60)
    app.run(host="0.0.0.0", port=port, debug=False, threaded=True)
