(() => {
  "use strict";

  // Motor común a todas las versiones del mapa. El diseño de cada una está en su CSS:
  // los colores de los puntos, los gráficos y el mapa base salen de las variables de :root.
  const DATOS = new URL("datos/", document.currentScript.src).href;
  const tono = (nombre) => getComputedStyle(document.documentElement).getPropertyValue(`--${nombre}`).trim();
  const ESQUELETO = `
  <header>
    <h1 id="titular" aria-live="polite">Cargando el mapa…</h1>
    <p id="bajada"></p>
  </header>

  <section id="zona" aria-label="Mapa">
    <div id="mapa"></div>
    <div class="botones">
      <button type="button" id="b-agua" aria-pressed="false" hidden><span class="muestra-agua" aria-hidden="true"></span>Zonas con agua</button>
      <button type="button" id="b-lista" aria-expanded="false" aria-controls="panel">Ver lista</button>
    </div>
    <aside id="panel" hidden tabindex="-1" aria-label="Detalle">
      <button type="button" id="cerrar" aria-label="Cerrar">×</button>
      <div id="contenido"></div>
    </aside>
  </section>

  <footer>
    <ul id="referencias" aria-label="Referencias"></ul>
    <p id="pie"></p>
    <details id="mas">
      <summary>Cómo leer este mapa</summary>
      <p id="nota"></p>
      <p id="fuentes"></p>
    </details>
  </footer>`;
  if (!document.getElementById("titular")) document.getElementById("app").insertAdjacentHTML("beforeend", ESQUELETO);

  // Mapa base: OpenStreetMap servido por OpenFreeMap (gratuito y apto para medios).
  const ESTILO = "https://tiles.openfreemap.org/styles/positron";
  const ENCUADRE = [[-61.6, -34.9], [-54.2, -25.1]];
  const LIMITES = [[-80, -58], [-45, -18]];
  const AJUSTE = { padding: { top: 62, bottom: 14, left: 18, right: 18 } };
  const HORAS_VIEJO = 36;

  const ESTADOS = {
    evacuacion: { color: tono("evacuacion"), texto: "Supera el nivel de evacuación", breve: "Evacuación", radio: 9, orden: 0 },
    alerta: { color: tono("alerta"), texto: "Supera el nivel de alerta", breve: "Alerta", radio: 7.5, orden: 1 },
    normal: { color: tono("normal"), texto: "Debajo del nivel de alerta", breve: "Debajo de alerta", radio: 5.5, orden: 2 },
    gris: { color: tono("sin"), texto: "Sin nivel de alerta definido", breve: "Sin nivel definido", radio: 4.5, orden: 3 },
  };

  const $ = (id) => document.getElementById(id);
  const parametros = new URLSearchParams(location.search);
  let datos, mapa, elegida = null, conAgua = false, enLista = false, origenFoco = null;
  const marcas = new Map();

  // ---------- utilidades ----------
  function el(etiqueta, attrs = {}, ...hijos) {
    const n = etiqueta === "svg" || el.svg.has(etiqueta)
      ? document.createElementNS("http://www.w3.org/2000/svg", etiqueta) : document.createElement(etiqueta);
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v !== null && v !== undefined) n.setAttribute(k, v);
    }
    n.append(...hijos.filter((h) => h !== null && h !== undefined));
    return n;
  }
  el.svg = new Set(["circle", "path", "line", "text", "g", "rect"]);

  const metros = (v) => v.toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " m";
  const aFecha = (dia) => new Date(dia + "T12:00:00-03:00");
  const zona = { timeZone: "America/Argentina/Buenos_Aires" };
  const diaDe = (f) => f.toLocaleDateString("en-CA", zona);
  const corto = (dia) => { const [, m, d] = dia.split("-"); return `${+d}/${+m}`; };
  const largo = (dia) => aFecha(dia).toLocaleDateString("es-AR", { ...zona, day: "numeric", month: "long" });

  function estadoDe(e) {
    const v = e.valor;
    if (e.alerta === null && e.evacuacion === null) return "gris";
    if (e.evacuacion !== null && v >= e.evacuacion) return "evacuacion";
    if (e.alerta !== null && v >= e.alerta) return "alerta";
    return "normal";
  }

  /** Texto completo en pantallas anchas y breve en el celular. */
  const dosLargos = (largo, breve) => el("span", {}, el("span", { class: "completo" }, largo), el("span", { class: "breve" }, breve));

  function icono(estado) {
    const { color, radio: r } = ESTADOS[estado];
    const lado = 2 * r + 3;
    return el("svg", { width: lado, height: lado, viewBox: `${-lado / 2} ${-lado / 2} ${lado} ${lado}`, "aria-hidden": "true" },
      el("circle", { r, fill: color, stroke: "#fff", "stroke-width": 1.5 }));
  }

  // ---------- mapa ----------
  async function estiloEnCastellano() {
    let estilo;
    try {
      const r = await fetch(ESTILO);
      if (!r.ok) throw new Error(r.status);
      estilo = await r.json();
    } catch {
      return { version: 8, sources: {}, layers: [{ id: "background", type: "background", paint: { "background-color": tono("mapa-fondo") } }] };
    }
    for (const c of estilo.layers) {
      const t = c.layout?.["text-field"];
      if (t && JSON.stringify(t).includes("name")) c.layout["text-field"] = ["coalesce", ["get", "name:es"], ["get", "name"]];
      if (c.id === "water") c.paint = { ...c.paint, "fill-color": tono("mapa-agua") };
      if (c.id === "waterway") c.paint = { ...c.paint, "line-color": tono("mapa-rio") };
      if (c.id === "background") c.paint = { ...c.paint, "background-color": tono("mapa-fondo") };
    }
    return estilo;
  }

  async function crearMapa() {
    const estilo = await estiloEnCastellano();
    mapa = new maplibregl.Map({
      container: "mapa", style: estilo, bounds: ENCUADRE, maxBounds: LIMITES, minZoom: 2.5, maxZoom: 13,
      fitBoundsOptions: AJUSTE, cooperativeGestures: true, dragRotate: false, pitchWithRotate: false,
      attributionControl: { compact: true },
      locale: {
        "CooperativeGesturesHandler.WindowsHelpText": "Usá Ctrl + la rueda para acercar el mapa",
        "CooperativeGesturesHandler.MacHelpText": "Usá ⌘ + la rueda para acercar el mapa",
        "CooperativeGesturesHandler.MobileHelpText": "Usá dos dedos para mover el mapa",
        "NavigationControl.ZoomIn": "Acercar", "NavigationControl.ZoomOut": "Alejar",
        "AttributionControl.ToggleAttribution": "Créditos del mapa", "Map.Title": "Mapa",
      },
    });
    mapa.touchZoomRotate.disableRotation();
    // El crédito completo está siempre visible en el pie; acá queda plegado
    mapa.once("idle", () => document.querySelector(".maplibregl-compact-show")?.classList.remove("maplibregl-compact-show"));
    mapa.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
    // Si cambia el tamaño (por ejemplo, al girar el celular) y nadie movió el mapa, se reencuadra
    let movido = false;
    mapa.on("movestart", (ev) => { if (ev.originalEvent || elegida) movido = true; });
    mapa.on("resize", () => { if (!movido) mapa.fitBounds(ENCUADRE, { ...AJUSTE, animate: false }); });
    mapa.on("load", () => { if (conAgua) mostrarAgua(true); });
    for (const e of datos.estaciones) {
      const boton = el("button", { type: "button", class: "punto", onclick: (ev) => { ev.stopPropagation(); elegir(e, boton); } });
      marcas.set(e.id, { boton, marca: new maplibregl.Marker({ element: boton }).setLngLat([e.lon, e.lat]).addTo(mapa) });
    }
  }

  function mostrarAgua(si) {
    conAgua = si;
    $("b-agua").setAttribute("aria-pressed", si);
    pintarReferencias();
    if (!mapa?.isStyleLoaded() && !mapa?.getLayer("agua")) return; // se completa en "load"
    if (si && !mapa.getSource("agua")) {
      mapa.addSource("agua", { type: "image", url: `${DATOS}agua.png?${encodeURIComponent(datos.actualizado)}`, coordinates: datos.satelite.esquinas });
      const rotulos = mapa.getStyle().layers.find((c) => c.type === "symbol")?.id;
      mapa.addLayer({ id: "agua", type: "raster", source: "agua", paint: { "raster-opacity": 0.85, "raster-resampling": "nearest", "raster-fade-duration": 0 } }, rotulos);
    }
    if (mapa.getLayer("agua")) mapa.setLayoutProperty("agua", "visibility", si ? "visible" : "none");
  }

  // ---------- textos y referencias ----------
  function contar() {
    const c = { evacuacion: 0, alerta: 0, normal: 0, gris: 0 };
    for (const e of datos.estaciones) c[estadoDe(e)]++;
    return c;
  }

  function pintarTextos() {
    const c = contar();
    const conDato = c.evacuacion + c.alerta + c.normal;
    const n = c.evacuacion || c.alerta;
    const nivel = c.evacuacion ? "evacuación" : "alerta";
    $("titular").replaceChildren(...n
      ? [`Los ríos superan el nivel de ${nivel} en `, el("strong", {}, `${n} de los ${conDato}`), " puntos con nivel definido"]
      : ["Ningún punto de medición supera el nivel de alerta"]);
    $("bajada").textContent = "Tocá un punto para ver la altura del río en ese lugar.";
  }

  function pintarReferencias() {
    const c = contar();
    const filas = ["evacuacion", "alerta", "normal", "gris"]
      .map((k) => el("li", {}, icono(k), dosLargos(ESTADOS[k].texto, ESTADOS[k].breve), `(${c[k]})`));
    if (conAgua) {
      const s = datos.satelite;
      filas.push(el("li", {}, el("span", { class: "muestra-agua" }), dosLargos("Zonas con agua vistas por satélite,", "Agua,"), `${corto(s.desde)} al ${corto(s.hasta)}`));
    }
    $("referencias").replaceChildren(...filas);
    $("nota").textContent = conAgua
      ? "La mancha azul es aproximada: puede incluir bañados y arrozales, y no distingue calles ni barrios. No es un pronóstico."
      : "Los niveles de alerta y evacuación los fijan las autoridades de cada lugar. Un punto rojo no significa que toda la ciudad esté inundada. En los puntos grises se mide el agua, pero no hay un nivel de alerta para comparar: eso no quiere decir que no haya riesgo.";
  }

  function pintarPuntos() {
    for (const e of datos.estaciones) {
      const m = marcas.get(e.id);
      if (!m) continue;
      const estado = estadoDe(e);
      m.boton.replaceChildren(icono(estado));
      m.boton.classList.toggle("elegido", elegida === e);
      m.boton.style.zIndex = elegida === e ? 9 : 4 - ESTADOS[estado].orden;
      m.boton.setAttribute("aria-label", `${e.nombre}: ${ESTADOS[estado].texto}, ${metros(e.valor)}`);
      m.boton.title = e.nombre;
    }
  }

  // ---------- panel ----------
  function abrirPanel(...nodos) {
    $("contenido").replaceChildren(...nodos);
    $("panel").hidden = false;
    $("panel").scrollTop = 0;
  }

  function cerrarPanel() {
    $("panel").hidden = true;
    elegida = null; enLista = false;
    $("b-lista").setAttribute("aria-expanded", "false");
    pintarPuntos();
    if (origenFoco?.isConnected) origenFoco.focus({ preventScroll: true });
    origenFoco = null;
  }

  function elegir(e, desde) {
    elegida = e; enLista = false;
    $("b-lista").setAttribute("aria-expanded", "false");
    origenFoco = marcas.get(e.id)?.boton || desde;
    pintarPuntos();
    pintarFicha(e);
    $("panel").focus({ preventScroll: true });
    if (mapa) {
      const alto = $("zona").clientHeight, celular = $("zona").clientWidth <= 600;
      mapa.easeTo({ center: [e.lon, e.lat], offset: celular ? [0, -Math.min($("panel").offsetHeight - document.querySelector("footer").offsetHeight, alto - 80) / 2] : [Math.min(170, $("zona").clientWidth / 5), 0], duration: 350 });
    }
  }

  function comparacion(e) {
    const v = e.valor;
    const ref = e.evacuacion !== null && v >= e.evacuacion ? ["evacuación", e.evacuacion]
      : e.alerta !== null ? ["alerta", e.alerta] : ["evacuación", e.evacuacion];
    const dif = v - ref[1];
    if (Math.abs(dif) < 0.005) return `Está justo en el nivel de ${ref[0]}.`;
    return `Está ${metros(Math.abs(dif))} ${dif > 0 ? "por encima" : "por debajo"} del nivel de ${ref[0]} (${metros(ref[1])}).`;
  }

  function pintarFicha(e) {
    const estado = estadoDe(e);
    const lugar = [e.rio && (/^(Río|Arroyo|Lago|Laguna|Canal|Riacho|Riachuelo|Estero|Dique|Embalse|Bajo|Cuenca|Bañado|Mar)( |$)/i.test(e.rio) ? e.rio : `Río ${e.rio}`), e.provincia].filter(Boolean).join(", ");
    const nodos = [el("h2", {}, e.nombre), el("p", { class: "lugar" }, lugar)];
    nodos.push(el("p", { class: "sello" }, icono(estado), ESTADOS[estado].texto),
      el("p", {}, estado === "gris"
        ? `El medidor marca ${metros(e.valor)}. Como no hay un nivel de alerta para este lugar, no se puede decir si es una altura normal o peligrosa.`
        : `El río mide ${metros(e.valor)}. ${comparacion(e)}`));
    const lectura = el("p", { class: "lectura chico", "aria-live": "polite" });
    const g = grafico(e, lectura);
    if (g) nodos.push(g, lectura);
    nodos.push(el("p", { class: "chico" }, `Última medición: ${largo(diaDe(new Date(e.fecha)))}.`));
    abrirPanel(...nodos);
  }

  function grafico(e, lectura) {
    const puntos = e.serie.map(([d, v]) => ({ d, v }));
    if (puntos.length < 2) return null;
    const W = 298, H = 168, m = { i: 4, d: 4, s: 18, b: 20 };
    const t = (d) => aFecha(d).getTime();
    const t0 = t(puntos[0].d), t1 = t(puntos.at(-1).d);
    const niveles = [["Evacuación", e.evacuacion, tono("evacuacion")], ["Alerta", e.alerta, tono("alerta")]].filter((n) => n[1] !== null);
    const valores = [...puntos.map((p) => p.v), ...niveles.map((n) => n[1])];
    let v0 = Math.min(...valores), v1 = Math.max(...valores);
    // Al menos 1 metro de escala, para que unos centímetros no parezcan una gran crecida
    const falta = Math.max(0, 1 - (v1 - v0)) / 2; v0 -= falta; v1 += falta;
    const aire = (v1 - v0 || 1) * 0.12; v0 -= aire; v1 += aire;
    const x = (d) => m.i + ((t(d) - t0) / (t1 - t0 || 1)) * (W - m.i - m.d);
    const y = (v) => H - m.b - ((v - v0) / (v1 - v0)) * (H - m.b - m.s);
    const linea = (ps) => ps.map((p, i) => `${i ? "L" : "M"}${x(p.d).toFixed(1)} ${y(p.v).toFixed(1)}`).join("");
    const ultimo = puntos.at(-1);

    const svg = el("svg", { class: "grafico", viewBox: `0 0 ${W} ${H}`, role: "img",
      "aria-label": `Altura del río en ${e.nombre}: ${puntos.map((p) => `${corto(p.d)} ${metros(p.v)}`).join("; ")}` });
    svg.append(el("text", { x: m.i, y: 10, class: "fuerte" }, "Altura del río en los últimos días"));
    // Rótulo de cada nivel: debajo si el río lo supera y arriba si no, para que la línea no lo tape
    const juntos = niveles.length === 2 && Math.abs(y(niveles[0][1]) - y(niveles[1][1])) < 14;
    niveles.forEach(([nombre, v, color], i) => {
      const abajo = juntos ? i === 1 : ultimo.v >= v;
      svg.append(el("line", { x1: m.i, x2: W - m.d, y1: y(v), y2: y(v), stroke: color, "stroke-width": 1.5 }),
        el("text", { x: W - m.d, y: y(v) + (abajo ? 12 : -4), "text-anchor": "end", stroke: "#fff", "stroke-width": 3, "paint-order": "stroke" }, nombre));
    });
    svg.append(el("path", { d: linea(puntos), fill: "none", stroke: tono("tinta"), "stroke-width": 2, "stroke-linejoin": "round" }));
    svg.append(el("circle", { cx: x(ultimo.d), cy: y(ultimo.v), r: 4, fill: tono("tinta"), stroke: "#fff", "stroke-width": 2 }));
    for (const [d, a] of [[puntos[0].d, "start"], [ultimo.d, "end"]]) svg.append(el("text", { x: x(d), y: H - 5, "text-anchor": a }, corto(d)));

    const guia = el("line", { y1: m.s, y2: H - m.b, stroke: tono("sin"), "stroke-width": 1, visibility: "hidden" });
    const bola = el("circle", { r: 4, fill: tono("tinta"), stroke: "#fff", "stroke-width": 2, visibility: "hidden" });
    svg.append(guia, bola);
    const marcar = (p) => {
      guia.setAttribute("x1", x(p.d)); guia.setAttribute("x2", x(p.d));
      bola.setAttribute("cx", x(p.d)); bola.setAttribute("cy", y(p.v));
      guia.setAttribute("visibility", "visible"); bola.setAttribute("visibility", "visible");
      lectura.textContent = `${largo(p.d)}: ${metros(p.v)}`;
    };
    const mover = (ev) => {
      const c = svg.getBoundingClientRect(), px = ((ev.clientX - c.left) / c.width) * W;
      marcar(puntos.reduce((a, b) => (Math.abs(x(b.d) - px) < Math.abs(x(a.d) - px) ? b : a)));
    };
    svg.addEventListener("pointermove", mover);
    svg.addEventListener("pointerdown", mover);
    return svg;
  }

  function pintarLista() {
    const filas = datos.estaciones.map((e) => ({ e, estado: estadoDe(e) }))
      .sort((a, b) => ESTADOS[a.estado].orden - ESTADOS[b.estado].orden || a.e.nombre.localeCompare(b.e.nombre, "es"))
      .map(({ e, estado }) => el("tr", {},
        el("td", {}, el("button", { type: "button", onclick: (ev) => elegir(e, ev.currentTarget) }, icono(estado),
          el("span", {}, e.nombre, el("small", {}, [e.provincia, ESTADOS[estado].texto.toLowerCase()].filter(Boolean).join(", "))))),
        el("td", {}, metros(e.valor))));
    abrirPanel(el("table", {}, el("caption", {}, "Altura de los ríos hoy"),
      el("thead", {}, el("tr", {}, el("th", { scope: "col" }, "Lugar"), el("th", { scope: "col" }, "Altura"))),
      el("tbody", {}, ...filas)));
  }

  // ---------- inicio ----------
  async function iniciar() {
    try {
      const r = await fetch(`${DATOS}datos.json`, { cache: "no-cache" });
      if (!r.ok) throw new Error(r.status);
      datos = await r.json();
    } catch {
      $("titular").textContent = "No pudimos cargar los datos";
      $("bajada").textContent = "Probá de nuevo en unos minutos.";
      $("b-lista").hidden = true;
      return;
    }
    conAgua = parametros.get("agua") === "1" && !!datos.satelite;

    pintarTextos(); pintarReferencias();
    const f = new Date(datos.actualizado);
    const viejo = Date.now() - f > HORAS_VIEJO * 36e5;
    const cuando = f.toLocaleString("es-AR", { ...zona, day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hour12: false });
    $("mas").open = innerWidth > 600;
    $("pie").append(el("span", viejo ? { class: "viejo" } : {}, viejo ? `Atención: datos sin actualizar desde el ${cuando}. ` : `Actualizado el ${cuando}. `),
      "Mapa: © ", el("a", { href: "https://www.openstreetmap.org/copyright", target: "_blank", rel: "noopener" }, "OpenStreetMap"), ".");
    $("fuentes").append("Fuentes: ", el("a", { href: "https://alerta.ina.gob.ar/pub/mapa", target: "_blank", rel: "noopener" }, "INA"), " y Prefectura",
      datos.satelite ? "; CONAE (satélite)" : "", ". Ante una emergencia, seguí las indicaciones de Defensa Civil.");

    $("cerrar").addEventListener("click", cerrarPanel);
    $("b-lista").addEventListener("click", (ev) => {
      elegida = null; enLista = true; origenFoco = ev.currentTarget;
      ev.currentTarget.setAttribute("aria-expanded", "true");
      pintarPuntos(); pintarLista(); $("panel").focus({ preventScroll: true });
    });
    document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && !$("panel").hidden) cerrarPanel(); });

    try {
      await crearMapa();
      pintarPuntos();
      if (datos.satelite) {
        $("b-agua").hidden = false;
        $("b-agua").setAttribute("aria-pressed", conAgua);
        $("b-agua").addEventListener("click", () => mostrarAgua(!conAgua));
      }
    } catch (err) {
      console.error(err);
      mapa = null; marcas.clear(); conAgua = false; pintarReferencias();
      $("mapa").replaceChildren(el("div", { class: "sin-mapa" }, "Tu navegador no puede mostrar el mapa. Tocá «Ver lista» para consultar los datos."));
    }
  }
  iniciar();
})();
