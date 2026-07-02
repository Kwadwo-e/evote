#!/usr/bin/env python3
import argparse
import base64
import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import socket
import sys
import threading
import time
from datetime import datetime, timezone
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse


SESSION_COOKIE = "myvote_session"
PASSWORD_ITERATIONS = 120000
MAX_BODY_BYTES = 10 * 1024 * 1024
DB_LOCK = threading.RLock()


def app_root():
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


ROOT_DIR = app_root()
PUBLIC_DIR = ROOT_DIR / "public"
if not PUBLIC_DIR.exists() and hasattr(sys, "_MEIPASS"):
    PUBLIC_DIR = Path(sys._MEIPASS) / "public"
DATA_DIR = Path(os.environ.get("MYVOTE_DATA_DIR", ROOT_DIR / "data"))
DB_PATH = DATA_DIR / "myvote-database.json"


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_date(value):
    text = str(value or "").strip()
    if not text:
        raise ValueError("Invalid date")
    if text.endswith("Z"):
        text = f"{text[:-1]}+00:00"
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        dt = dt.astimezone()
    return dt.astimezone(timezone.utc)


def to_iso(value):
    return parse_date(value).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def make_id(prefix):
    return f"{prefix}_{secrets.token_hex(12)}"


def normalize_index(index_number):
    return re.sub(r"\s+", "", str(index_number or "").strip()).upper()


def clean_name(value):
    return re.sub(r"\s+", " ", str(value or "").strip())


def create_password_hash(password, salt=None):
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac(
        "sha512",
        str(password).encode("utf-8"),
        salt.encode("utf-8"),
        PASSWORD_ITERATIONS,
        dklen=64,
    ).hex()
    return {"salt": salt, "hash": digest}


def verify_password(password, user):
    if not user or not user.get("passwordHash") or not user.get("salt"):
        return False
    candidate = create_password_hash(password, user["salt"])["hash"]
    return hmac.compare_digest(candidate, user["passwordHash"])


def ensure_db():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if DB_PATH.exists():
        return
    created_at = now_iso()
    password = create_password_hash("ChangeMe@2026")
    db = {
        "meta": {
            "app": "MyVote",
            "createdAt": created_at,
            "updatedAt": created_at,
            "schemaVersion": 1,
        },
        "users": [
            {
                "id": "usr_admin",
                "role": "admin",
                "fullName": "Election Administrator",
                "indexNumber": "EC-ADMIN",
                "salt": password["salt"],
                "passwordHash": password["hash"],
                "status": "accepted",
                "createdAt": created_at,
                "updatedAt": created_at,
            }
        ],
        "elections": [],
        "candidates": [],
        "votes": [],
        "audit": [],
        "sessions": [],
    }
    save_db(db)


def load_db():
    ensure_db()
    with DB_PATH.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def save_db(db):
    db["meta"]["updatedAt"] = now_iso()
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    temp_path = DB_PATH.with_suffix(".json.tmp")
    with temp_path.open("w", encoding="utf-8") as handle:
        json.dump(db, handle, indent=2)
        handle.write("\n")
    temp_path.replace(DB_PATH)


def public_user(user):
    if not user:
        return None
    return {
        "id": user.get("id"),
        "role": user.get("role"),
        "fullName": user.get("fullName"),
        "indexNumber": user.get("indexNumber"),
        "status": user.get("status"),
        "createdAt": user.get("createdAt"),
        "updatedAt": user.get("updatedAt"),
    }


def validate_password(password):
    return len(str(password or "")) >= 6


def validate_photo_data_url(value):
    if not value:
        return ""
    photo = str(value)
    if len(photo) > 6 * 1024 * 1024:
        raise HttpError(400, "Candidate photo is too large.")
    if not re.match(r"^data:image/(png|jpe?g|webp|gif);base64,", photo, re.I):
        raise HttpError(400, "Candidate photo must be an image file.")
    try:
        base64.b64decode(photo.split(",", 1)[1], validate=False)
    except Exception as exc:
        raise HttpError(400, "Candidate photo must be a valid image file.") from exc
    return photo


def election_status(election, date=None):
    date = date or datetime.now(timezone.utc)
    try:
        start = parse_date(election.get("startAt"))
        end = parse_date(election.get("endAt"))
    except Exception:
        return "invalid"
    if date < start:
        return "upcoming"
    if date > end:
        return "closed"
    return "active"


def assert_valid_election_window(start_at, end_at):
    try:
        start = parse_date(start_at)
        end = parse_date(end_at)
    except Exception as exc:
        raise HttpError(400, "Enter valid opening and expiring date/time values.") from exc
    if end <= start:
        raise HttpError(400, "The expiring date/time must be after the opening date/time.")


def eligible_index_numbers_from_body(db, body):
    accepted = {
        user["indexNumber"]
        for user in db["users"]
        if user.get("role") == "voter" and user.get("status") == "accepted"
    }
    incoming = body.get("eligibleIndexNumbers", [])
    if not isinstance(incoming, list):
        incoming = re.split(r"[\s,;]+", str(incoming or ""))
    return sorted({normalize_index(item) for item in incoming if normalize_index(item) in accepted})


def summarize_election(db, election, voter=None):
    candidates = [item for item in db["candidates"] if item.get("electionId") == election.get("id")]
    votes = [item for item in db["votes"] if item.get("electionId") == election.get("id")]
    voter_votes = []
    if voter:
        voter_votes = [
            vote
            for vote in votes
            if vote.get("voterUserId") == voter.get("id")
            or vote.get("voterIndexNumber") == voter.get("indexNumber")
        ]
    result = dict(election)
    result.update(
        {
            "status": election_status(election),
            "candidateCount": len(candidates),
            "voteCount": len(votes),
            "positionCount": len({candidate.get("position") for candidate in candidates}),
            "voterHasVoted": len(voter_votes) > 0,
        }
    )
    return result


def build_results(db, election_id):
    election = next((item for item in db["elections"] if item.get("id") == election_id), None)
    if not election:
        return None
    candidates = [item for item in db["candidates"] if item.get("electionId") == election_id]
    votes = [item for item in db["votes"] if item.get("electionId") == election_id]
    totals_by_position = {}
    for vote in votes:
        position = vote.get("position")
        totals_by_position[position] = totals_by_position.get(position, 0) + 1
    voted_indexes = {vote.get("voterIndexNumber") for vote in votes}
    rows = []
    for candidate in candidates:
        vote_count = len([vote for vote in votes if vote.get("candidateId") == candidate.get("id")])
        total_for_position = totals_by_position.get(candidate.get("position"), 0)
        rows.append(
            {
                "candidateId": candidate.get("id"),
                "fullName": candidate.get("fullName"),
                "position": candidate.get("position"),
                "votes": vote_count,
                "percentage": round((vote_count / total_for_position) * 100, 2)
                if total_for_position
                else 0,
            }
        )
    rows.sort(key=lambda row: (row["position"], -row["votes"], row["fullName"]))
    return {
        "election": summarize_election(db, election),
        "eligibleVoters": len(election.get("eligibleIndexNumbers", [])),
        "votersWhoSubmitted": len(voted_indexes),
        "rows": rows,
    }


def network_urls(port):
    urls = [f"http://localhost:{port}"]
    ips = set()
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("10.255.255.255", 1))
            ips.add(probe.getsockname()[0])
    except OSError:
        pass
    hostnames = {socket.gethostname()}
    try:
        hostnames.add(socket.getfqdn())
    except OSError:
        pass
    for hostname in hostnames:
        try:
            for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
                ips.add(info[4][0])
        except OSError:
            pass
    for ip in sorted(ips):
        if ip and not ip.startswith("127."):
            urls.append(f"http://{ip}:{port}")
    return list(dict.fromkeys(urls))


class HttpError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


class MyVoteHandler(BaseHTTPRequestHandler):
    server_version = "MyVotePython/1.0"

    def do_GET(self):
        self.route()

    def do_POST(self):
        self.route()

    def do_PATCH(self):
        self.route()

    def do_DELETE(self):
        self.route()

    def log_message(self, fmt, *args):
        print(f"{self.address_string()} - {fmt % args}")

    def route(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/api/"):
            self.handle_api(parsed)
            return
        self.serve_static(parsed.path)

    def client_ip(self):
        forwarded = self.headers.get("x-forwarded-for", "")
        if forwarded:
            return forwarded.split(",", 1)[0].strip()
        return self.client_address[0] if self.client_address else ""

    def parse_json_body(self):
        length = int(self.headers.get("content-length") or 0)
        if length > MAX_BODY_BYTES:
            raise HttpError(413, "Request is too large.")
        if length <= 0:
            return {}
        raw = self.rfile.read(length).decode("utf-8")
        if not raw:
            return {}
        try:
            return json.loads(raw)
        except json.JSONDecodeError as exc:
            raise HttpError(400, "Invalid JSON request body.") from exc

    def send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_error_json(self, status, message):
        self.send_json(status, {"error": message})

    def send_download(self, filename, payload):
        body = json.dumps(payload, indent=2).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def set_session_cookie(self, session_id):
        self.send_header(
            "Set-Cookie",
            f"{SESSION_COOKIE}={session_id}; HttpOnly; SameSite=Lax; Path=/; Max-Age={60 * 60 * 12}",
        )

    def clear_session_cookie(self):
        self.send_header(
            "Set-Cookie",
            f"{SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0",
        )

    def cookie_value(self, name):
        jar = cookies.SimpleCookie(self.headers.get("cookie", ""))
        morsel = jar.get(name)
        return morsel.value if morsel else ""

    def current_session(self, db):
        session_id = self.cookie_value(SESSION_COOKIE)
        if not session_id:
            return None, None
        session = next(
            (item for item in db["sessions"] if item.get("id") == session_id and not item.get("logoutAt")),
            None,
        )
        if not session:
            return None, None
        user = next((item for item in db["users"] if item.get("id") == session.get("userId")), None)
        return session, user

    def require_role(self, db, role):
        session, user = self.current_session(db)
        if not user or user.get("role") != role:
            raise HttpError(401, "Please log in again.")
        if role == "voter" and user.get("status") != "accepted":
            raise HttpError(403, "This voter account is not accepted for voting.")
        return session, user

    def log_audit(self, db, event_type, details=None, user=None, session=None):
        details = details or {}
        db["audit"].insert(
            0,
            {
                "id": make_id("aud"),
                "type": event_type,
                "userId": user.get("id") if user else details.get("userId"),
                "role": user.get("role") if user else details.get("role"),
                "indexNumber": user.get("indexNumber")
                if user
                else normalize_index(details.get("indexNumber", "")),
                "ipAddress": self.client_ip(),
                "userAgent": self.headers.get("user-agent", ""),
                "sessionId": session.get("id") if session else details.get("sessionId"),
                "details": details,
                "createdAt": now_iso(),
            },
        )
        if len(db["audit"]) > 20000:
            db["audit"] = db["audit"][:20000]

    def handle_api(self, parsed):
        try:
            with DB_LOCK:
                db = load_db()
                self.dispatch_api(parsed, db)
        except HttpError as exc:
            self.send_error_json(exc.status, exc.message)
        except Exception as exc:
            print(exc)
            self.send_error_json(500, "Server error.")

    def dispatch_api(self, parsed, db):
        method = self.command
        path = parsed.path

        if method == "GET" and path == "/api/meta":
            self.send_json(
                200,
                {
                    "app": "MyVote",
                    "serverTime": now_iso(),
                    "host": self.server.server_address[0],
                    "port": self.server.server_address[1],
                    "networkUrls": network_urls(self.server.server_address[1]),
                },
            )
            return

        if method == "GET" and path == "/api/session":
            session, user = self.current_session(db)
            if session and user:
                session["lastSeenAt"] = now_iso()
                save_db(db)
            self.send_json(
                200,
                {
                    "user": public_user(user),
                    "session": {
                        "id": session.get("id"),
                        "createdAt": session.get("createdAt"),
                        "lastSeenAt": session.get("lastSeenAt"),
                    }
                    if session
                    else None,
                },
            )
            return

        if method == "POST" and path == "/api/register":
            self.register_voter(db)
            return

        if method == "POST" and path == "/api/login":
            self.login(db)
            return

        if method == "POST" and path == "/api/logout":
            self.logout(db)
            return

        if method == "POST" and path == "/api/heartbeat":
            self.heartbeat(db)
            return

        if path.startswith("/api/admin/"):
            self.handle_admin_api(parsed, db)
            return

        if path.startswith("/api/voter/"):
            self.handle_voter_api(parsed, db)
            return

        raise HttpError(404, "API route not found.")

    def register_voter(self, db):
        body = self.parse_json_body()
        full_name = clean_name(body.get("fullName"))
        index_number = normalize_index(body.get("indexNumber"))
        if not full_name or not index_number or not validate_password(body.get("password")):
            raise HttpError(400, "Enter full name, index number, and a password of at least 6 characters.")
        if any(user.get("indexNumber") == index_number for user in db["users"]):
            raise HttpError(409, "This index number is already registered.")
        password = create_password_hash(body.get("password"))
        created_at = now_iso()
        user = {
            "id": make_id("usr"),
            "role": "voter",
            "fullName": full_name,
            "indexNumber": index_number,
            "salt": password["salt"],
            "passwordHash": password["hash"],
            "status": "pending",
            "createdAt": created_at,
            "updatedAt": created_at,
        }
        db["users"].append(user)
        self.log_audit(db, "voter_registered", {"indexNumber": index_number}, user)
        save_db(db)
        self.send_json(201, {"voter": public_user(user)})

    def login(self, db):
        body = self.parse_json_body()
        index_number = normalize_index(body.get("indexNumber"))
        portal = "admin" if body.get("portal") == "admin" else "voter"
        user = next((item for item in db["users"] if item.get("indexNumber") == index_number), None)
        password_ok = verify_password(body.get("password"), user)
        role_ok = user and (
            (portal == "admin" and user.get("role") == "admin")
            or (portal == "voter" and user.get("role") == "voter")
        )
        status_ok = user and (user.get("role") == "admin" or user.get("status") == "accepted")

        if not user or not password_ok or not role_ok or not status_ok:
            self.log_audit(
                db,
                "login_failed",
                {
                    "indexNumber": index_number,
                    "portal": portal,
                    "reason": "invalid_credentials"
                    if not user or not password_ok or not role_ok
                    else f"account_{user.get('status')}",
                },
            )
            save_db(db)
            message = (
                f"This voter account is {user.get('status')}."
                if user and user.get("role") == "voter" and user.get("status") != "accepted"
                else "Invalid login details."
            )
            raise HttpError(401, message)

        created_at = now_iso()
        session = {
            "id": make_id("ses"),
            "userId": user["id"],
            "role": user["role"],
            "indexNumber": user["indexNumber"],
            "createdAt": created_at,
            "lastSeenAt": created_at,
            "logoutAt": None,
            "secondsSpent": 0,
            "ipAddress": self.client_ip(),
            "userAgent": self.headers.get("user-agent", ""),
        }
        db["sessions"].insert(0, session)
        self.log_audit(db, "login_success", {"indexNumber": index_number, "portal": portal}, user, session)
        save_db(db)

        body_bytes = json.dumps({"user": public_user(user)}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.set_session_cookie(session["id"])
        self.send_header("Content-Length", str(len(body_bytes)))
        self.end_headers()
        self.wfile.write(body_bytes)

    def logout(self, db):
        session, user = self.current_session(db)
        if session:
            seconds = max(0, round((time.time() - parse_date(session["createdAt"]).timestamp())))
            session["logoutAt"] = now_iso()
            session["lastSeenAt"] = session["logoutAt"]
            session["secondsSpent"] = seconds
            self.log_audit(db, "logout", {"secondsSpent": seconds}, user, session)
            save_db(db)
        body_bytes = json.dumps({"ok": True}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.clear_session_cookie()
        self.send_header("Content-Length", str(len(body_bytes)))
        self.end_headers()
        self.wfile.write(body_bytes)

    def heartbeat(self, db):
        session, _user = self.current_session(db)
        if session:
            seconds = max(0, round((time.time() - parse_date(session["createdAt"]).timestamp())))
            session["lastSeenAt"] = now_iso()
            session["secondsSpent"] = seconds
            save_db(db)
        self.send_json(200, {"ok": True})

    def handle_admin_api(self, parsed, db):
        method = self.command
        path = parsed.path
        session, user = self.require_role(db, "admin")

        if method == "GET" and path == "/api/admin/dashboard":
            self.send_json(
                200,
                {
                    "voters": [public_user(item) for item in db["users"] if item.get("role") == "voter"],
                    "elections": [summarize_election(db, item) for item in db["elections"]],
                    "candidates": db["candidates"],
                    "results": [build_results(db, item.get("id")) for item in db["elections"]],
                    "audit": db["audit"][:500],
                    "sessions": db["sessions"][:500],
                },
            )
            return

        if method == "PATCH" and path == "/api/admin/settings":
            self.admin_update_settings(db, user, session)
            return

        if method == "POST" and path == "/api/admin/voters":
            self.admin_create_voter(db, user, session)
            return

        voter_match = re.match(r"^/api/admin/voters/([^/]+)$", path)
        if voter_match and method == "PATCH":
            self.admin_update_voter(db, user, session, unquote(voter_match.group(1)))
            return
        if voter_match and method == "DELETE":
            self.admin_delete_voter(db, user, session, unquote(voter_match.group(1)))
            return

        if method == "POST" and path == "/api/admin/elections":
            self.admin_create_election(db, user, session)
            return

        election_match = re.match(r"^/api/admin/elections/([^/]+)$", path)
        if election_match and method == "PATCH":
            self.admin_update_election(db, user, session, unquote(election_match.group(1)))
            return
        if election_match and method == "DELETE":
            self.admin_delete_election(db, user, session, unquote(election_match.group(1)))
            return

        if method == "POST" and path == "/api/admin/candidates":
            self.admin_create_candidate(db, user, session)
            return

        candidate_match = re.match(r"^/api/admin/candidates/([^/]+)$", path)
        if candidate_match and method == "PATCH":
            self.admin_update_candidate(db, user, session, unquote(candidate_match.group(1)))
            return
        if candidate_match and method == "DELETE":
            self.admin_delete_candidate(db, user, session, unquote(candidate_match.group(1)))
            return

        if method == "GET" and path == "/api/admin/results":
            election_id = parse_qs(parsed.query).get("electionId", [""])[0]
            result = build_results(db, election_id)
            if not result:
                raise HttpError(404, "Election not found.")
            self.send_json(200, result)
            return

        if method == "GET" and path == "/api/admin/audit":
            self.send_json(200, {"audit": db["audit"][:2000], "sessions": db["sessions"][:2000]})
            return

        if method == "GET" and path == "/api/admin/database/download":
            self.log_audit(db, "admin_downloaded_database", {}, user, session)
            save_db(db)
            self.send_download(f"myvote-database-{now_iso()[:10]}.json", load_db())
            return

        raise HttpError(404, "Admin API route not found.")

    def admin_update_settings(self, db, user, session):
        body = self.parse_json_body()
        next_admin_id = normalize_index(body.get("adminId") or user.get("indexNumber"))
        if not next_admin_id:
            raise HttpError(400, "Admin ID is required.")
        if not verify_password(body.get("currentPassword"), user):
            raise HttpError(403, "Current password is incorrect.")
        if any(item.get("id") != user.get("id") and item.get("indexNumber") == next_admin_id for item in db["users"]):
            raise HttpError(409, "This Admin ID is already in use.")
        new_password = str(body.get("newPassword") or "")
        if new_password and not validate_password(new_password):
            raise HttpError(400, "New password must be at least 6 characters.")

        previous_admin_id = user.get("indexNumber")
        user["indexNumber"] = next_admin_id
        if new_password:
            password = create_password_hash(new_password)
            user["salt"] = password["salt"]
            user["passwordHash"] = password["hash"]
        user["updatedAt"] = now_iso()
        for item in db["sessions"]:
            if item.get("userId") == user.get("id"):
                item["indexNumber"] = user["indexNumber"]
        self.log_audit(
            db,
            "admin_updated_settings",
            {
                "adminIdChanged": previous_admin_id != next_admin_id,
                "passwordChanged": bool(new_password),
            },
            user,
            session,
        )
        save_db(db)
        self.send_json(200, {"user": public_user(user)})

    def admin_create_voter(self, db, user, session):
        body = self.parse_json_body()
        full_name = clean_name(body.get("fullName"))
        index_number = normalize_index(body.get("indexNumber"))
        status = body.get("status") if body.get("status") in ["accepted", "pending", "suspended"] else "accepted"
        if not full_name or not index_number or not validate_password(body.get("password")):
            raise HttpError(400, "Enter full name, index number, and a password of at least 6 characters.")
        if any(item.get("indexNumber") == index_number for item in db["users"]):
            raise HttpError(409, "This index number is already registered.")
        password = create_password_hash(body.get("password"))
        created_at = now_iso()
        voter = {
            "id": make_id("usr"),
            "role": "voter",
            "fullName": full_name,
            "indexNumber": index_number,
            "salt": password["salt"],
            "passwordHash": password["hash"],
            "status": status,
            "createdAt": created_at,
            "updatedAt": created_at,
        }
        db["users"].append(voter)
        self.log_audit(db, "admin_created_voter", {"voterId": voter["id"], "indexNumber": index_number}, user, session)
        save_db(db)
        self.send_json(201, {"voter": public_user(voter)})

    def admin_update_voter(self, db, user, session, voter_id):
        body = self.parse_json_body()
        voter = next((item for item in db["users"] if item.get("id") == voter_id and item.get("role") == "voter"), None)
        if not voter:
            raise HttpError(404, "Voter not found.")
        if "fullName" in body:
            voter["fullName"] = clean_name(body.get("fullName"))
        if body.get("status") in ["accepted", "pending", "suspended"]:
            voter["status"] = body["status"]
        if body.get("password"):
            if not validate_password(body.get("password")):
                raise HttpError(400, "Password must be at least 6 characters.")
            password = create_password_hash(body.get("password"))
            voter["salt"] = password["salt"]
            voter["passwordHash"] = password["hash"]
        voter["updatedAt"] = now_iso()
        self.log_audit(db, "admin_updated_voter", {"voterId": voter["id"], "status": voter["status"]}, user, session)
        save_db(db)
        self.send_json(200, {"voter": public_user(voter)})

    def admin_delete_voter(self, db, user, session, voter_id):
        voter = next((item for item in db["users"] if item.get("id") == voter_id and item.get("role") == "voter"), None)
        if not voter:
            raise HttpError(404, "Voter not found.")
        db["users"] = [item for item in db["users"] if item.get("id") != voter["id"]]
        for election in db["elections"]:
            election["eligibleIndexNumbers"] = [
                item for item in election.get("eligibleIndexNumbers", []) if item != voter["indexNumber"]
            ]
        self.log_audit(db, "admin_deleted_voter", {"voterId": voter["id"], "indexNumber": voter["indexNumber"]}, user, session)
        save_db(db)
        self.send_json(200, {"ok": True})

    def admin_create_election(self, db, user, session):
        body = self.parse_json_body()
        title = clean_name(body.get("title"))
        assert_valid_election_window(body.get("startAt"), body.get("endAt"))
        if not title:
            raise HttpError(400, "Election title is required.")
        created_at = now_iso()
        election = {
            "id": make_id("ele"),
            "title": title,
            "startAt": to_iso(body.get("startAt")),
            "endAt": to_iso(body.get("endAt")),
            "eligibleIndexNumbers": eligible_index_numbers_from_body(db, body),
            "createdAt": created_at,
            "updatedAt": created_at,
        }
        db["elections"].insert(0, election)
        self.log_audit(db, "admin_created_election", {"electionId": election["id"], "title": title}, user, session)
        save_db(db)
        self.send_json(201, {"election": summarize_election(db, election)})

    def admin_update_election(self, db, user, session, election_id):
        body = self.parse_json_body()
        election = next((item for item in db["elections"] if item.get("id") == election_id), None)
        if not election:
            raise HttpError(404, "Election not found.")
        next_start_at = to_iso(body.get("startAt")) if body.get("startAt") else election["startAt"]
        next_end_at = to_iso(body.get("endAt")) if body.get("endAt") else election["endAt"]
        assert_valid_election_window(next_start_at, next_end_at)
        if "title" in body:
            election["title"] = clean_name(body.get("title"))
        election["startAt"] = next_start_at
        election["endAt"] = next_end_at
        if "eligibleIndexNumbers" in body:
            election["eligibleIndexNumbers"] = eligible_index_numbers_from_body(db, body)
        election["updatedAt"] = now_iso()
        self.log_audit(db, "admin_updated_election", {"electionId": election["id"]}, user, session)
        save_db(db)
        self.send_json(200, {"election": summarize_election(db, election)})

    def admin_delete_election(self, db, user, session, election_id):
        election = next((item for item in db["elections"] if item.get("id") == election_id), None)
        if not election:
            raise HttpError(404, "Election not found.")
        db["elections"] = [item for item in db["elections"] if item.get("id") != election["id"]]
        db["candidates"] = [item for item in db["candidates"] if item.get("electionId") != election["id"]]
        db["votes"] = [item for item in db["votes"] if item.get("electionId") != election["id"]]
        self.log_audit(db, "admin_deleted_election", {"electionId": election["id"], "title": election["title"]}, user, session)
        save_db(db)
        self.send_json(200, {"ok": True})

    def admin_create_candidate(self, db, user, session):
        body = self.parse_json_body()
        election = next((item for item in db["elections"] if item.get("id") == body.get("electionId")), None)
        full_name = clean_name(body.get("fullName"))
        position = clean_name(body.get("position"))
        if not election or not full_name or not position:
            raise HttpError(400, "Select an election and enter candidate full name and position.")
        photo = validate_photo_data_url(body.get("photoDataUrl"))
        if not photo:
            raise HttpError(400, "Candidate photo is required.")
        created_at = now_iso()
        candidate = {
            "id": make_id("can"),
            "electionId": election["id"],
            "fullName": full_name,
            "position": position,
            "photoDataUrl": photo,
            "createdAt": created_at,
            "updatedAt": created_at,
        }
        db["candidates"].append(candidate)
        self.log_audit(db, "admin_created_candidate", {"candidateId": candidate["id"], "electionId": election["id"]}, user, session)
        save_db(db)
        self.send_json(201, {"candidate": candidate})

    def admin_update_candidate(self, db, user, session, candidate_id):
        body = self.parse_json_body()
        candidate = next((item for item in db["candidates"] if item.get("id") == candidate_id), None)
        if not candidate:
            raise HttpError(404, "Candidate not found.")
        if "fullName" in body:
            candidate["fullName"] = clean_name(body.get("fullName"))
        if "position" in body:
            candidate["position"] = clean_name(body.get("position"))
        if body.get("electionId") and any(item.get("id") == body.get("electionId") for item in db["elections"]):
            candidate["electionId"] = body["electionId"]
        if "photoDataUrl" in body:
            candidate["photoDataUrl"] = validate_photo_data_url(body.get("photoDataUrl"))
        candidate["updatedAt"] = now_iso()
        self.log_audit(db, "admin_updated_candidate", {"candidateId": candidate["id"]}, user, session)
        save_db(db)
        self.send_json(200, {"candidate": candidate})

    def admin_delete_candidate(self, db, user, session, candidate_id):
        candidate = next((item for item in db["candidates"] if item.get("id") == candidate_id), None)
        if not candidate:
            raise HttpError(404, "Candidate not found.")
        if any(vote.get("candidateId") == candidate["id"] for vote in db["votes"]):
            raise HttpError(409, "This candidate already has votes and cannot be deleted.")
        db["candidates"] = [item for item in db["candidates"] if item.get("id") != candidate["id"]]
        self.log_audit(db, "admin_deleted_candidate", {"candidateId": candidate["id"]}, user, session)
        save_db(db)
        self.send_json(200, {"ok": True})

    def handle_voter_api(self, parsed, db):
        method = self.command
        path = parsed.path
        session, user = self.require_role(db, "voter")

        if method == "GET" and path == "/api/voter/elections":
            elections = [
                summarize_election(db, election, user)
                for election in db["elections"]
                if user["indexNumber"] in election.get("eligibleIndexNumbers", [])
            ]
            self.send_json(200, {"elections": elections})
            return

        ballot_match = re.match(r"^/api/voter/ballot/([^/]+)$", path)
        if ballot_match and method == "GET":
            election_id = unquote(ballot_match.group(1))
            election = next((item for item in db["elections"] if item.get("id") == election_id), None)
            if not election or user["indexNumber"] not in election.get("eligibleIndexNumbers", []):
                raise HttpError(403, "You are not registered for this election.")
            if election_status(election) != "active":
                raise HttpError(403, "This election is not currently open.")
            if any(vote.get("electionId") == election["id"] and vote.get("voterUserId") == user["id"] for vote in db["votes"]):
                raise HttpError(409, "You have already submitted your vote for this election.")
            candidates = [item for item in db["candidates"] if item.get("electionId") == election["id"]]
            self.send_json(200, {"election": summarize_election(db, election, user), "candidates": candidates})
            return

        if method == "POST" and path == "/api/voter/vote":
            self.submit_vote(db, user, session)
            return

        raise HttpError(404, "Voter API route not found.")

    def submit_vote(self, db, user, session):
        body = self.parse_json_body()
        election = next((item for item in db["elections"] if item.get("id") == body.get("electionId")), None)
        if not election or user["indexNumber"] not in election.get("eligibleIndexNumbers", []):
            raise HttpError(403, "You are not registered for this election.")
        if election_status(election) != "active":
            raise HttpError(403, "This election is not currently open.")
        if any(vote.get("electionId") == election["id"] and vote.get("voterUserId") == user["id"] for vote in db["votes"]):
            raise HttpError(409, "You have already submitted your vote for this election.")
        candidates = [item for item in db["candidates"] if item.get("electionId") == election["id"]]
        positions = list(dict.fromkeys(candidate.get("position") for candidate in candidates))
        if not positions:
            raise HttpError(400, "This election has no candidates yet.")
        selections = body.get("selections") or {}
        created_at = now_iso()
        votes = []
        for position in positions:
            candidate_id = selections.get(position)
            candidate = next(
                (
                    item
                    for item in candidates
                    if item.get("id") == candidate_id and item.get("position") == position
                ),
                None,
            )
            if not candidate:
                raise HttpError(400, f"Select one candidate for {position}.")
            votes.append(
                {
                    "id": make_id("vot"),
                    "electionId": election["id"],
                    "candidateId": candidate["id"],
                    "position": position,
                    "voterUserId": user["id"],
                    "voterIndexNumber": user["indexNumber"],
                    "ipAddress": self.client_ip(),
                    "createdAt": created_at,
                }
            )
        db["votes"].extend(votes)
        self.log_audit(db, "vote_submitted", {"electionId": election["id"], "positions": len(positions)}, user, session)
        save_db(db)
        self.send_json(201, {"ok": True})

    def serve_static(self, request_path):
        try:
            decoded = unquote(request_path.split("?", 1)[0])
            relative = decoded.lstrip("/") or "index.html"
            target = (PUBLIC_DIR / relative).resolve()
            public_resolved = PUBLIC_DIR.resolve()
            if public_resolved not in target.parents and target != public_resolved:
                self.send_response(403)
                self.end_headers()
                self.wfile.write(b"Forbidden")
                return
            if target.is_dir():
                target = target / "index.html"
            if not target.exists():
                target = PUBLIC_DIR / "index.html"
            content_type = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
            if target.suffix == ".webmanifest":
                content_type = "application/manifest+json"
            if target.suffix == ".js":
                content_type = "application/javascript"
            if target.suffix == ".css":
                content_type = "text/css"
            data = target.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", f"{content_type}; charset=utf-8" if content_type.startswith(("text/", "application/javascript", "application/json", "application/manifest")) else content_type)
            self.send_header("Cache-Control", "no-store" if target.suffix == ".html" else "public, max-age=3600")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except Exception as exc:
            print(exc)
            self.send_response(500)
            self.end_headers()
            self.wfile.write(b"Server error")


def parse_args():
    parser = argparse.ArgumentParser(description="Run the MyVote local election server.")
    parser.add_argument("--host", default=os.environ.get("HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "4173")))
    return parser.parse_args()


def main():
    args = parse_args()
    ensure_db()
    httpd = ThreadingHTTPServer((args.host, args.port), MyVoteHandler)
    print("MyVote is running.")
    for url in network_urls(args.port):
        print(f"  {url}")
    print("Default E.C. login: EC-ADMIN / ChangeMe@2026")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nMyVote stopped.")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
