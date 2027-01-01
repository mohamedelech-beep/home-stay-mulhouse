"""Lit les prix, les nuits minimum et les nuits libres dans Smoobu et ecrit tarifs.json pour le site.

Lecture seule : ce script ne modifie rien dans Smoobu. Le fichier produit est
public et ne contient que des prix, des durees minimum et libre/occupe, jamais de donnees de
voyageurs. Cle et secret : variables SMOOBU_API_KEY et SMOOBU_API_SECRET.
"""
import base64, hashlib, hmac, json, os, sys, uuid
from datetime import date, datetime, timedelta, timezone
from urllib.parse import quote
from urllib.request import Request, urlopen

URL = os.environ.get("SMOOBU_URL", "https://login.smoobu.com")
LOGEMENTS = [3588352, 3246087, 2646818, 2178751]


def lire(chemin, params):
    cle, secret = os.environ["SMOOBU_API_KEY"], os.environ["SMOOBU_API_SECRET"]
    query = "&".join(f"{quote(str(k), safe='')}={quote(str(v), safe='')}" for k, v in sorted(params))
    heure, nonce = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), str(uuid.uuid4())
    texte = "\n".join(["GET", chemin, query, heure, nonce, hashlib.sha256(b"").hexdigest(), cle])
    signature = base64.b64encode(hmac.new(secret.encode(), texte.encode(), hashlib.sha256).digest()).decode()
    req = Request(f"{URL}{chemin}?{query}", headers={
        "X-API-Key": cle, "X-Timestamp": heure, "X-Nonce": nonce,
        "X-Signature": signature, "Content-Type": "application/json"})
    with urlopen(req, timeout=30) as r:
        return json.load(r)


debut = date.today()
fin = debut + timedelta(days=364)
sortie = {}
for ident in LOGEMENTS:
    data = lire("/api/rates", [("apartments[]", ident), ("start_date", debut), ("end_date", fin)])["data"]
    jours = data.get(str(ident)) if isinstance(data, dict) else None
    if not jours:
        sys.exit(f"Aucun tarif recu pour le logement {ident}")
    sortie[str(ident)] = {j: [v.get("price"), v.get("min_length_of_stay") or 1, 1 if (v.get("available") or 0) > 0 else 0] for j, v in sorted(jours.items())}
with open("tarifs.json", "w") as f:
    json.dump({"maj": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "dispo": True, "logements": sortie}, f, separators=(",", ":"))
print("OK :", {k: len(v) for k, v in sortie.items()})
