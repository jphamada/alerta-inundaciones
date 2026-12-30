"""Junta los datos del mapa y los deja en sitio/datos/.

Se ejecuta dos veces por día (ver .github/workflows/actualizar.yml).
Si una fuente falla se conserva lo último que se publicó de esa fuente.
Requiere: pip install -r requirements.txt
"""
import io
import json
import math
import re
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from difflib import SequenceMatcher
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
from PIL import Image

RAIZ = Path(__file__).resolve().parent
SALIDA = RAIZ / "sitio" / "datos"
LUGARES = RAIZ / "estaciones.json"  # nombres, ríos y provincias; se puede editar a mano
HISTORIAL = RAIZ / "historial.json"
AR = timezone(timedelta(hours=-3))
AHORA = datetime.now(timezone.utc)

INA = "https://alerta.ina.gob.ar/geoserver/wfs?" + urllib.parse.urlencode({
    "service": "wfs", "version": "2.0.0", "request": "GetFeature",
    "outputFormat": "application/json", "srsName": "EPSG:4326"}) + "&typeNames="
CONAE = "https://geoservicios2.conae.gov.ar/geoserver/Inundaciones/wms"
CAPA_CONAE = "NOAA20-SNPP-GOES19_VIIRS-VIIRS-ABI_FLD_"
GEOREF = "https://apis.datos.gob.ar/georef/api/ubicacion"

DIAS_MAXIMOS = 3          # una lectura más vieja que esto no se publica
MINIMO_ESTACIONES = 40    # si llegan menos, algo anda mal: no se pisa lo anterior
LECTURA_MINIMA = -3       # metros; por debajo se considera falla del sensor
DIAS_SATELITE = 4         # imágenes que se combinan para rellenar las nubes
AGUA_MINIMA = 50          # % del píxel cubierto de agua para pintarlo
CAJA = (-65.0, -36.0, -53.0, -21.7)  # oeste, sur, este, norte
ANCHO_IMAGEN = 1900

RIOS = {
    "PARANAMED": "Paraná", "PARANAINF": "Paraná", "PARANAGUAZU": "Paraná Guazú",
    "PARANADELASPALMAS": "Paraná de las Palmas", "PARANAIBICUY": "Paraná Ibicuy",
    "SALADOSANTAFE": "Salado", "Salado Santafesino": "Salado", "IGUAZU": "Iguazú",
    "SANJAVIER": "San Javier", "RIODELAPLATA": "Río de la Plata", "LUJAN": "Luján",
    "CANALGAFOTRE": "", "LATINTA": "La Tinta",
    "CHANA": "Chaná",
}


def bajar(url, datos=None, intentos=3, espera=60):
    cab = {"User-Agent": "mapa-crecidas/1.0"}
    if datos is not None:
        cab["Content-Type"] = "application/json"
    for i in range(intentos):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, datos, cab), timeout=espera) as r:
                return r.read()
        except OSError:
            if i == intentos - 1:
                raise
            time.sleep(3 * (i + 1))


def capa(nombre):
    return json.loads(bajar(INA + nombre))["features"]


def leer(ruta, defecto):
    return json.loads(ruta.read_text("utf-8")) if ruta.exists() else defecto


def guardar(ruta, datos, **op):
    tmp = ruta.with_suffix(".tmp")
    tmp.write_text(json.dumps(datos, ensure_ascii=False, **op) + "\n", "utf-8")
    tmp.replace(ruta)


def fecha(texto):
    return datetime.fromisoformat(texto.replace("Z", "+00:00"))


def numero(v):
    """Número redondeado, o None. El INA usa 0 para 'sin umbral'."""
    return None if v in (None, "") else round(float(v), 2)


def umbral(v):
    return numero(v) or None


def serie(v):
    return json.loads(v) if isinstance(v, str) else (v or [])


def estado(valor, alerta, evacuacion):
    if alerta is None and evacuacion is None:
        return "gris"  # se mide, pero no hay con qué comparar
    if evacuacion is not None and valor >= evacuacion:
        return "evacuacion"
    if alerta is not None and valor >= alerta:
        return "alerta"
    return "normal"


def ultimo_por_dia(puntos):
    dias = {}
    for f, v in sorted(puntos):
        dias[fecha(f).astimezone(AR).date().isoformat()] = numero(v)
    return sorted(dias.items())


def distancia_km(a, b):
    dy = (a["lat"] - b["lat"]) * 111
    dx = (a["lon"] - b["lon"]) * 111 * math.cos(math.radians(a["lat"]))
    return math.hypot(dx, dy)


def expandir(texto):
    """Desarrolla las abreviaturas que usan las redes de medición."""
    for patron, valor in ((r"\bA[°º]\s*", "Arroyo "), (r"\bSta\.\s*", "Santa "), (r"\bPte\.\s*", "Puente "),
                          (r"\b(?:RN|Ruta Nac\.)\s*(?:N[°º]\s*)?(?=\d)", "Ruta Nacional "),
                          (r"\bRP\s*(?:N[°º]\s*)?(?=\d)", "Ruta Provincial ")):
        texto = re.sub(patron, valor, texto)
    return texto.strip()


def separar_nombre(nombre, rio, red):
    """La red sat2 escribe 'Río - Lugar'; la red bdhi, 'Lugar - Ruta...'."""
    nombre = re.sub(r"\s+(MET|LIM|HID)$", "", nombre.strip()).replace("–", "-")
    if red == "sat2":
        partes = re.split(r"\s+-\s*|\s*-\s+", nombre, maxsplit=1)
        if len(partes) == 2:
            rio, nombre = rio or partes[0], partes[1]
        nombre = re.sub(r"\s+-\s*(RN|RP)\b.*$", "", nombre)
    else:
        nombre = re.sub(r"\s+-\s+(Ruta|RP).*$", "", nombre)
    nombre, rio = expandir(nombre), expandir(rio or "")
    rio = RIOS.get(rio, rio.title() if rio and rio.isupper() else rio)
    return nombre, rio or ""


def estaciones():
    lista = []
    for f in capa("public2:ultimas_alturas_con_timeseries"):
        p = f["properties"]
        alerta, evac = umbral(p["nivel_de_alerta"]), umbral(p["nivel_de_evacuacion"])
        if not f["geometry"] or p["valor"] is None or float(p["valor"]) < LECTURA_MINIMA:
            continue
        if AHORA - fecha(p["fecha"]) > timedelta(days=DIAS_MAXIMOS):
            continue
        lon, lat = f["geometry"]["coordinates"][:2]
        valor = numero(p["valor"])
        nombre, rio = separar_nombre(p["nombre"], p["rio"], p["tabla"])
        lista.append({
            "id": str(p["unid"]), "red": p["tabla"], "nombre": nombre, "rio": rio,
            "lon": round(lon, 4), "lat": round(lat, 4), "valor": valor,
            "alerta": alerta, "evacuacion": evac, "estado": estado(valor, alerta, evac),
            "fecha": p["fecha"], "serie": ultimo_por_dia(serie(p["timeseries"])),
        })
    con_nivel = sum(e["estado"] != "gris" for e in lista)
    if con_nivel < MINIMO_ESTACIONES:
        raise RuntimeError(f"El INA devolvió solo {con_nivel} estaciones con umbrales")
    return sin_repetidas(lista)


def mismo_lugar(a, b):
    km = distancia_km(a, b)
    if "gris" not in (a["estado"], b["estado"]):
        return km < 8 and abs((a["alerta"] or 0) - (b["alerta"] or 0)) < 0.1
    parecido = SequenceMatcher(None, a["nombre"].lower(), b["nombre"].lower()).ratio()
    return km < 0.5 or (km < 10 and parecido > 0.7)


def sin_repetidas(lista):
    """Un mismo puerto puede estar en dos redes: queda la que tiene niveles y, si no, la de Prefectura."""
    lista.sort(key=lambda e: (e["estado"] == "gris", e["red"] != "alturas_prefe"))
    unicas = []
    for e in lista:
        if not any(u["red"] != e["red"] and mismo_lugar(u, e) for u in unicas):
            unicas.append(e)
    return unicas


def completar_lugares(lista):
    """Agrega provincia y correcciones de nombre guardadas en estaciones.json."""
    lugares = leer(LUGARES, {})
    nuevas = [e for e in lista if e["id"] not in lugares]
    if nuevas:
        cuerpo = json.dumps({"ubicaciones": [{"lat": e["lat"], "lon": e["lon"]} for e in nuevas]}).encode()
        try:
            for e, r in zip(nuevas, json.loads(bajar(GEOREF, cuerpo))["resultados"]):
                prov = (r["ubicacion"].get("provincia") or {}).get("nombre") or ""
                prov = "Tierra del Fuego" if prov.startswith("Tierra del Fuego") else prov
                lugares[e["id"]] = {"nombre": e["nombre"], "rio": e["rio"], "provincia": prov}
            guardar(LUGARES, lugares, indent=1)
        except (OSError, KeyError, ValueError) as err:
            print("Aviso: sin provincias nuevas:", err)
    for e in lista:
        e["provincia"] = ""
        e.update(lugares.get(e["id"], {}))


def pronosticos():
    """{id: [[día, valor central, mínimo, máximo], ...]}, un punto por día."""
    centro, bajo, alto = ("medio", "main"), ("inferior", "p05", "p01"), ("superior", "p95", "p99")
    salida = {}
    for f in capa("a5:last_prono_public_by_var"):
        p = f["properties"]
        dias = {}
        for f_punto, valor, tipo in sorted(serie(p["timeseries"])):
            d = dias.setdefault(fecha(f_punto).astimezone(AR).date().isoformat(), {})
            for clave, tipos in (("c", centro), ("b", bajo), ("a", alto)):
                if tipo in tipos:
                    d[clave] = numero(valor)
        hoy = AHORA.astimezone(AR).date().isoformat()
        puntos = [[d, v["c"], v.get("b"), v.get("a")] for d, v in sorted(dias.items()) if d > hoy and "c" in v]
        if puntos:
            salida[str(p["estacion_id"])] = {"emitido": p["fecha_emision"], "puntos": puntos}
    return salida


def mercator(lon, lat):
    r = 6378137
    return r * math.radians(lon), r * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))


def porcentaje_agua(rgb):
    """Traduce los colores de la escala de CONAE a % de superficie con agua."""
    base = [(0, (26, 150, 65)), (25, (166, 217, 106)), (50, (255, 255, 191)), (75, (253, 174, 97)), (100, (215, 25, 28))]
    pasos = np.arange(101)
    escala = np.stack([np.interp(pasos, [b[0] for b in base], [b[1][c] for b in base]) for c in range(3)], 1)
    return ((rgb[:, None, :].astype(float) - escala[None]) ** 2).sum(2).argmin(1)


def satelite():
    x0, y0 = mercator(CAJA[0], CAJA[1])
    x1, y1 = mercator(CAJA[2], CAJA[3])
    alto = round(ANCHO_IMAGEN * (y1 - y0) / (x1 - x0))
    caps = bajar(CONAE + "?service=WMS&version=1.3.0&request=GetCapabilities").decode("utf-8", "replace")
    dias = {int(n): d for n, d in re.findall(
        re.escape(CAPA_CONAE) + r"(\d+)</Name>\s*<Title>[^<]*?(\d{4}-\d\d-\d\d)", caps)}
    usar = sorted(dias)[:DIAS_SATELITE]
    limite = (AHORA - timedelta(days=7)).date().isoformat()
    if not usar or dias[usar[0]] < limite:
        raise RuntimeError("CONAE no tiene imágenes recientes")

    def imagen(n):
        q = urllib.parse.urlencode({
            "service": "WMS", "version": "1.1.1", "request": "GetMap", "layers": f"{CAPA_CONAE}{n}",
            "styles": "", "srs": "EPSG:3857", "bbox": f"{x0},{y0},{x1},{y1}", "width": ANCHO_IMAGEN,
            "height": alto, "format": "image/png", "transparent": "true"})
        return np.array(Image.open(io.BytesIO(bajar(f"{CONAE}?{q}"))).convert("RGBA"))

    with ThreadPoolExecutor(4) as pool:
        capas = list(pool.map(imagen, usar))
    agua = np.zeros((alto, ANCHO_IMAGEN), np.uint8)
    pendiente = np.ones_like(agua, bool)
    for im in capas:  # de la más nueva a la más vieja
        colores, indice = np.unique(im.reshape(-1, 4), axis=0, return_inverse=True)
        rgb = colores[:, :3].astype(int)
        nube = (colores[:, 3] > 0) & (np.ptp(rgb, axis=1) < 40) & (rgb.max(1) < 170)
        permanente = (rgb[:, 2] > 200) & (rgb[:, 0] < 60)
        pct = np.where((colores[:, 3] == 0) | nube | permanente, 0, porcentaje_agua(rgb))
        indice = indice.reshape(agua.shape)
        ver = pendiente & ~nube[indice]
        agua[ver] = pct[indice][ver]
        pendiente &= nube[indice]
    dibujo = Image.fromarray((agua >= AGUA_MINIMA).astype(np.uint8), "P")
    dibujo.putpalette([255, 255, 255, 29, 95, 209])
    tmp = SALIDA / "agua.tmp"
    dibujo.save(tmp, "PNG", transparency=0, optimize=True, bits=1)
    tmp.replace(SALIDA / "agua.png")
    o, s, e, n = CAJA
    return {"desde": dias[usar[-1]], "hasta": dias[usar[0]],
            "nubes": round(100 * float(pendiente.mean())),
            "esquinas": [[o, n], [e, n], [e, s], [o, s]]}


def main():
    SALIDA.mkdir(parents=True, exist_ok=True)
    previo = leer(SALIDA / "datos.json", {})
    with ThreadPoolExecutor(3) as pool:
        t_est, t_pro, t_sat = pool.submit(estaciones), pool.submit(pronosticos), pool.submit(satelite)
    lista = t_est.result()  # sin estaciones no hay mapa: el error corta y queda lo anterior
    completar_lugares(lista)
    fallas = []
    try:
        pron = t_pro.result()
    except Exception as err:
        fallas.append(f"pronóstico: {err}")
        hoy = AHORA.astimezone(AR).date().isoformat()
        pron = {e["id"]: {**e["pronostico"], "puntos": [p for p in e["pronostico"]["puntos"] if p[0] > hoy]}
                for e in previo.get("estaciones", []) if e.get("pronostico")}
    try:
        agua = t_sat.result()
    except Exception as err:
        fallas.append(f"satélite: {err}")
        agua = previo.get("satelite")
    for e in lista:
        del e["red"]
        if pron.get(e["id"], {}).get("puntos"):
            e["pronostico"] = pron[e["id"]]
    lista.sort(key=lambda e: (e["rio"], -e["lat"]))
    ahora = AHORA.isoformat(timespec="seconds")
    guardar(SALIDA / "datos.json", {"actualizado": ahora, "satelite": agua, "estaciones": lista}, separators=(",", ":"))

    historial = leer(HISTORIAL, [])
    historial.append({"fecha": ahora, "alturas": {e["id"]: e["valor"] for e in lista}})
    guardar(HISTORIAL, historial[-1500:], separators=(",", ":"))

    cuenta = {k: sum(e["estado"] == k for e in lista) for k in ("evacuacion", "alerta", "normal", "gris")}
    print(f"{len(lista)} estaciones {cuenta}, {sum('pronostico' in e for e in lista)} con pronóstico, satélite {agua}")
    for f in fallas:
        print("::warning::Se conservó el dato anterior de", f)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
