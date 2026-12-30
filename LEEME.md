# Mapa de la altura de los ríos

Mapa para incrustar en notas. Muestra dónde los ríos superan los niveles de alerta y evacuación, el pronóstico a una y dos semanas y las zonas con agua vistas por satélite.

## Verlo en la computadora

```
pip install -r requirements.txt
python actualizar.py
python -m http.server 8765 --directory sitio
```

Abrir http://localhost:8765 o http://localhost:8765/ejemplo-nota.html (el mapa dentro de una nota).

## Ponerlo en una nota

```html
<iframe src="https://jphamada.github.io/alerta-inundaciones/" title="Mapa de la altura de los ríos" loading="lazy"
  width="100%" height="700" style="width:100%;height:clamp(600px,88vh,760px);border:0"></iframe>
```

Se puede elegir con qué abre agregando a la dirección:

- `?vista=semana` o `?vista=quincena`: pronóstico
- `?agua=1`: zonas con agua encendidas

## Publicarlo

1. Subir esta carpeta a un repositorio de GitHub, rama `main`.
2. En Settings > Pages, elegir "GitHub Actions" como origen.
3. En Actions, ejecutar "Actualizar datos y publicar" una vez.

Después se actualiza solo a las 10:37 y 22:37 (GitHub puede demorarse). También se puede ejecutar a mano.

## Cómo funciona

- `actualizar.py` junta los datos y los guarda en `sitio/datos/`. Los lectores leen esa copia, no los servidores del INA ni de CONAE.
- Si falla el pronóstico o el satélite, queda el dato anterior. Si falla el INA, no se publica nada nuevo. Pasadas 36 horas sin actualizar, el mapa lo avisa.
- `estaciones.json` tiene nombre, río y provincia de cada punto. Se puede corregir a mano.
- `historial.json` guarda las alturas de cada actualización.

## Criterios

- Se muestran puntos con una medición de los últimos 3 días.
- Los grises no tienen nivel de alerta ni de evacuación definido. Aparecen solo en la vista "Hoy" y no cuentan en el titular.
- Si un puerto aparece en dos redes, se usa la de Prefectura.
- "Una semana" usa el pronóstico más cercano a 7 días (entre 4 y 10); "dos semanas", el más cercano a 14 (entre 11 y 17).
- La capa satelital combina 4 días para reducir los huecos por nubes y pinta donde al menos la mitad del píxel tiene agua no permanente.

Fuentes: INA, Prefectura, CONAE, Georef. Mapa base: OpenFreeMap, con datos de OpenStreetMap.
