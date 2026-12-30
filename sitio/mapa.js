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
    <div class="vistas" id="vistas" role="group" aria-label="Momento que muestra el mapa"></div>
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
    sin: { color: tono("sin"), texto: "Sin pronóstico", breve: "Sin pronóstico", radio: 3.5, orden: 3 },
  };
  // Cada vista futura usa el pronóstico del día más cercano a "dias", dentro del rango.
  const VISTAS = {
    hoy: { boton: "Hoy" },
    semana: { boton: "En una semana", dias: 7, rango: [4, 10] },
    quincena: { boton: "En dos semanas", dias: 14, rango: [11, 17] },
  };

  const $ = (id) => document.getElementById(id);
  const parametros = new URLSearchParams(location.search);
  let datos, mapa, vista = "hoy", elegida = null, conAgua = false, enLista = false, origenFoco = null;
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
  const diasHasta = (dia) => Math.round((aFecha(dia) - aFecha(diaDe(new Date()))) / 864e5);

  function estadoDe(v, e) {
    if (sinNivel(e)) return "gris";
    if (e.evacuacion !== null && v >= e.evacuacion) return "evacuacion";
    if (e.alerta !== null && v >= e.alerta) return "alerta";
    return "normal";
  }

  const textoEstado = (k, futuro = vista !== "hoy") => (futuro
    ? ESTADOS[k].texto.replace("Supera", "Superaría").replace("Debajo", "Quedaría debajo") : ESTADOS[k].texto);

  /** Texto completo en pantallas anchas y breve en el celular. */
  const dosLargos = (largo, breve) => el("span", {}, el("span", { class: "completo" }, largo), el("span", { class: "breve" }, breve));

  const sinNivel = (e) => e.alerta === null && e.evacuacion === null;

  /** Situación de una estación en la vista elegida. */
  function situacion(e, v = vista) {
    if (v === "hoy") return { estado: estadoDe(e.valor, e), valor: e.valor, dia: diaDe(new Date(e.fecha)) };
    if (sinNivel(e)) return { estado: "oculto" }; // solo se muestra en "Hoy"
    const { dias, rango } = VISTAS[v];
    const p = (e.pronostico?.puntos || [])
      .map((x) => ({ x, d: diasHasta(x[0]) }))
      .filter(({ d }) => d >= rango[0] && d <= rango[1])
      .sort((a, b) => Math.abs(a.d - dias) - Math.abs(b.d - dias))[0]?.x;
    if (!p) return { estado: "sin" };
    const dif = p[1] - e.valor;
    return { estado: estadoDe(p[1], e), valor: p[1], dia: p[0], min: p[2], max: p[3],
      rumbo: Math.abs(dif) < 0.1 ? "igual" : dif > 0 ? "sube" : "baja", dif };
  }

  function icono(estado, rumbo) {
    const { color, radio } = ESTADOS[estado];
    const r = rumbo ? 10 : radio;
    const flecha = { sube: "M0 5V-5M-4 -1L0 -5L4 -1", baja: "M0 -5V5M-4 1L0 5L4 1", igual: "M-4.5 -2H4.5M-4.5 2H4.5" }[rumbo];
    const lado = 2 * r + 3;
    return el("svg", { width: lado, height: lado, viewBox: `${-lado / 2} ${-lado / 2} ${lado} ${lado}`, "aria-hidden": "true" },
      el("circle", { r, fill: color, stroke: "#fff", "stroke-width": 1.5 }),
      flecha ? el("path", { d: flecha, fill: "none", stroke: estado === "alerta" ? tono("tinta") : "#fff", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round" }) : null);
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
    const c = { evacuacion: 0, alerta: 0, normal: 0, gris: 0, sin: 0, oculto: 0 };
    for (const e of datos.estaciones) c[situacion(e).estado]++;
    return c;
  }

  function pintarTextos() {
    const c = contar();
    const conDato = c.evacuacion + c.alerta + c.normal;
    const n = c.evacuacion || c.alerta;
    const nivel = c.evacuacion ? "evacuación" : "alerta";
    if (vista === "hoy") {
      $("titular").replaceChildren(...n
        ? [`Los ríos superan el nivel de ${nivel} en `, el("strong", {}, `${n} de los ${conDato}`), " puntos con nivel definido"]
        : [`Ningún punto de medición supera el nivel de alerta`]);
      $("bajada").textContent = "Tocá un punto para ver la altura del río en ese lugar.";
    } else {
      const dias = datos.estaciones.map((e) => situacion(e).dia).filter(Boolean).sort();
      const [a, b] = [dias[0], dias.at(-1)];
      $("titular").replaceChildren(...n
        ? [`${VISTAS[vista].boton}, los ríos superarían el nivel de ${nivel} en `, el("strong", {}, `${n} de los ${conDato}`), " puntos con pronóstico"]
        : [`${VISTAS[vista].boton}, ningún punto con pronóstico superaría el nivel de alerta`]);
      $("bajada").textContent = `${a === b ? `Para el ${largo(a)}` : `Entre el ${largo(a)} y el ${largo(b)}`}. La flecha indica si el río subiría o bajaría.`;
    }
  }

  function pintarReferencias() {
    const c = contar();
    const filas = ["evacuacion", "alerta", "normal", vista === "hoy" ? "gris" : "sin"]
      .map((k) => el("li", {}, icono(k), dosLargos(textoEstado(k), ESTADOS[k].breve), `(${c[k]})`));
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
      const s = situacion(e);
      m.boton.hidden = s.estado === "oculto";
      if (m.boton.hidden) continue;
      m.boton.replaceChildren(icono(s.estado, s.rumbo));
      m.boton.classList.toggle("elegido", elegida === e);
      m.boton.style.zIndex = elegida === e ? 9 : 4 - ESTADOS[s.estado].orden;
      m.boton.setAttribute("aria-label", `${e.nombre}: ${textoEstado(s.estado)}${s.valor === undefined ? "" : ", " + metros(s.valor)}`);
      m.boton.title = e.nombre;
    }
  }

  const tienePronostico = (v) => datos.estaciones.some((e) => situacion(e, v).dia);

  function pintarVistas() {
    const botones = Object.entries(VISTAS)
      .filter(([k]) => k === "hoy" || tienePronostico(k))
      .map(([k, v]) => el("button", { type: "button", "data-vista": k, "aria-pressed": k === vista, onclick: () => cambiarVista(k) }, v.boton));
    $("vistas").replaceChildren(...botones);
    $("vistas").hidden = botones.length < 2;
  }

  function cambiarVista(v) {
    vista = v;
    for (const b of $("vistas").children) b.setAttribute("aria-pressed", b.dataset.vista === v);
    pintarTextos(); pintarReferencias(); pintarPuntos();
    if (enLista) pintarLista(); else if (elegida) pintarFicha(elegida);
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

  function comparacion(v, e, futuro) {
    const ref = e.evacuacion !== null && v >= e.evacuacion ? ["evacuación", e.evacuacion]
      : e.alerta !== null ? ["alerta", e.alerta] : ["evacuación", e.evacuacion];
    const dif = v - ref[1];
    const es = futuro ? "Estaría" : "Está";
    if (Math.abs(dif) < 0.005) return `${es} justo en el nivel de ${ref[0]}.`;
    return `${es} ${metros(Math.abs(dif))} ${dif > 0 ? "por encima" : "por debajo"} del nivel de ${ref[0]} (${metros(ref[1])}).`;
  }

  function pintarFicha(e) {
    const s = situacion(e), futuro = vista !== "hoy";
    const lugar = [e.rio && (/^(Río|Arroyo|Lago|Laguna|Canal|Riacho|Riachuelo|Estero|Dique|Embalse|Bajo|Cuenca|Bañado|Mar)( |$)/i.test(e.rio) ? e.rio : `Río ${e.rio}`), e.provincia].filter(Boolean).join(", ");
    const nodos = [el("h2", {}, e.nombre), el("p", { class: "lugar" }, lugar)];
    if (s.estado === "sin" || s.estado === "oculto") {
      nodos.push(el("p", {}, "No hay pronóstico publicado para este lugar y ese plazo."));
    } else if (s.estado === "gris") {
      nodos.push(el("p", { class: "sello" }, icono("gris"), ESTADOS.gris.texto),
        el("p", {}, `El medidor marca ${metros(s.valor)}. Como no hay un nivel de alerta para este lugar, no se puede decir si es una altura normal o peligrosa.`));
    } else {
      nodos.push(el("p", { class: "sello" }, icono(s.estado, s.rumbo), textoEstado(s.estado)));
      nodos.push(el("p", {}, futuro
        ? `El ${largo(s.dia)} el río mediría unos ${metros(s.valor)}. ${comparacion(s.valor, e, true)}`
        : `El río mide ${metros(s.valor)}. ${comparacion(s.valor, e, false)}`));
      if (futuro) {
        const cambio = s.rumbo === "igual" ? "Casi igual que hoy" : `${metros(Math.abs(s.dif))} ${s.dif > 0 ? "más" : "menos"} que hoy`;
        nodos.push(el("p", {}, cambio + (s.min !== null && s.max !== null ? `. Puede variar entre ${metros(s.min)} y ${metros(s.max)}.` : ".")));
      }
    }
    const lectura = el("p", { class: "lectura chico", "aria-live": "polite" });
    const g = grafico(e, lectura);
    if (g) nodos.push(g, lectura);
    nodos.push(el("p", { class: "chico" }, `Última medición: ${largo(diaDe(new Date(e.fecha)))}.` +
      (e.pronostico ? ` Pronóstico del INA emitido el ${largo(diaDe(new Date(e.pronostico.emitido)))}.` : "")));
    abrirPanel(...nodos);
  }

  function grafico(e, lectura) {
    const pasado = e.serie.map(([d, v]) => ({ d, v }));
    const futuro = (e.pronostico?.puntos || []).filter((p) => diasHasta(p[0]) > 0).map(([d, v, a, b]) => ({ d, v, a, b, futuro: true }));
    const todos = [...pasado, ...futuro];
    if (todos.length < 2) return null;
    const W = 298, H = 168, m = { i: 4, d: 4, s: 18, b: 20 };
    const t = (d) => aFecha(d).getTime();
    const t0 = t(todos[0].d), t1 = t(todos.at(-1).d);
    const niveles = [["Evacuación", e.evacuacion, tono("evacuacion")], ["Alerta", e.alerta, tono("alerta")]].filter((n) => n[1] !== null);
    const valores = [...todos.flatMap((p) => [p.v, p.a, p.b]), ...niveles.map((n) => n[1])].filter((v) => v !== null && v !== undefined);
    let v0 = Math.min(...valores), v1 = Math.max(...valores);
    // Al menos 1 metro de escala, para que unos centímetros no parezcan una gran crecida
    const falta = Math.max(0, 1 - (v1 - v0)) / 2; v0 -= falta; v1 += falta;
    const aire = (v1 - v0 || 1) * 0.12; v0 -= aire; v1 += aire;
    const x = (d) => m.i + ((t(d) - t0) / (t1 - t0 || 1)) * (W - m.i - m.d);
    const y = (v) => H - m.b - ((v - v0) / (v1 - v0)) * (H - m.b - m.s);
    const linea = (ps) => ps.map((p, i) => `${i ? "L" : "M"}${x(p.d).toFixed(1)} ${y(p.v).toFixed(1)}`).join("");
    const ultimo = pasado.at(-1);

    const svg = el("svg", { class: "grafico", viewBox: `0 0 ${W} ${H}`, role: "img",
      "aria-label": `Altura del río en ${e.nombre}: ${todos.map((p) => `${corto(p.d)}${p.futuro ? " (pronóstico)" : ""} ${metros(p.v)}`).join("; ")}` });
    svg.append(el("text", { x: m.i, y: 10, class: "fuerte" }, futuro.length ? "Altura del río: medida y pronóstico" : "Altura del río en los últimos días"));
    const banda = futuro.filter((p) => p.a !== null && p.b !== null);
    if (banda.length) {
      const ini = ultimo ? [{ d: ultimo.d, a: ultimo.v, b: ultimo.v }] : [];
      const z = [...ini, ...banda];
      svg.append(el("path", { fill: tono("tinta"), opacity: 0.1, d: z.map((p, i) => `${i ? "L" : "M"}${x(p.d)} ${y(p.b)}`).join("") + z.reverse().map((p) => `L${x(p.d)} ${y(p.a)}`).join("") + "Z" }));
    }
    // Rótulos de los niveles: separados aunque los valores sean casi iguales
    const juntos = niveles.length === 2 && Math.abs(y(niveles[0][1]) - y(niveles[1][1])) < 13;
    niveles.forEach(([nombre, v, color], i) => {
      svg.append(el("line", { x1: m.i, x2: W - m.d, y1: y(v), y2: y(v), stroke: color, "stroke-width": 1.5 }),
        el("text", { x: W - m.d, y: y(v) + (i === 1 && (juntos || y(v) < 32) ? 12 : -4), "text-anchor": "end", stroke: "#fff", "stroke-width": 3, "paint-order": "stroke" }, nombre));
    });
    if (pasado.length > 1) svg.append(el("path", { d: linea(pasado), fill: "none", stroke: tono("tinta"), "stroke-width": 2, "stroke-linejoin": "round" }));
    if (futuro.length) svg.append(el("path", { d: linea(ultimo ? [ultimo, ...futuro] : futuro), fill: "none", stroke: tono("tinta"), "stroke-width": 2, "stroke-dasharray": "4 4" }));
    if (ultimo) svg.append(el("circle", { cx: x(ultimo.d), cy: y(ultimo.v), r: 4, fill: tono("tinta"), stroke: "#fff", "stroke-width": 2 }));
    const ejes = [[todos[0].d, "start"], [todos.at(-1).d, "end"]];
    if (futuro.length && ultimo) ejes.push([ultimo.d, "middle"]);
    for (const [d, a] of ejes) svg.append(el("text", { x: x(d), y: H - 5, "text-anchor": a }, corto(d)));

    const guia = el("line", { y1: m.s, y2: H - m.b, stroke: tono("sin"), "stroke-width": 1, visibility: "hidden" });
    const bola = el("circle", { r: 4, fill: tono("tinta"), stroke: "#fff", "stroke-width": 2, visibility: "hidden" });
    svg.append(guia, bola);
    const marcar = (p) => {
      guia.setAttribute("x1", x(p.d)); guia.setAttribute("x2", x(p.d));
      bola.setAttribute("cx", x(p.d)); bola.setAttribute("cy", y(p.v));
      guia.setAttribute("visibility", "visible"); bola.setAttribute("visibility", "visible");
      lectura.textContent = `${largo(p.d)}: ${metros(p.v)}${p.futuro ? " (pronóstico)" : ""}`;
    };
    const mover = (ev) => {
      const c = svg.getBoundingClientRect(), px = ((ev.clientX - c.left) / c.width) * W;
      marcar(todos.reduce((a, b) => (Math.abs(x(b.d) - px) < Math.abs(x(a.d) - px) ? b : a)));
    };
    svg.addEventListener("pointermove", mover);
    svg.addEventListener("pointerdown", mover);
    return svg;
  }

  function pintarLista() {
    const filas = datos.estaciones.map((e) => ({ e, s: situacion(e) })).filter(({ s }) => s.valor !== undefined)
      .sort((a, b) => ESTADOS[a.s.estado].orden - ESTADOS[b.s.estado].orden || a.e.nombre.localeCompare(b.e.nombre, "es"))
      .map(({ e, s }) => el("tr", {},
        el("td", {}, el("button", { type: "button", onclick: (ev) => elegir(e, ev.currentTarget) }, icono(s.estado, s.rumbo),
          el("span", {}, e.nombre, el("small", {}, [e.provincia, textoEstado(s.estado).toLowerCase()].filter(Boolean).join(", "))))),
        el("td", {}, metros(s.valor))));
    abrirPanel(el("table", {}, el("caption", {}, vista === "hoy" ? "Altura de los ríos hoy" : `Pronóstico: ${VISTAS[vista].boton.toLowerCase()}`),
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
    const pedida = parametros.get("vista");
    if (VISTAS[pedida] && tienePronostico(pedida)) vista = pedida;
    conAgua = parametros.get("agua") === "1" && !!datos.satelite;

    pintarVistas(); pintarTextos(); pintarReferencias();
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
