# Editor de respuestas (`editor.html`)

Para arreglar errores de registro (una opción mal tocada en modo encuestador, un número mal digitado, un folio
equivocado). **La respuesta original nunca se modifica ni se borra**: cada corrección es un registro aparte, firmado.

## Cómo se usa

1. Entra con tu cuenta y elige la encuesta.
2. Escribe el **folio**. «0012», «12» y «N° 12» son lo mismo. Si hay varios casos con ese folio, eliges por fecha; si
   el folio fue corregido, también se encuentra por el original. Sin folio: lista de respuestas con filtro (o su ID).
3. Cambia solo lo que está mal → **Revisar y guardar** → motivo (obligatorio) y nota → confirmar.

La búsqueda usa el ítem indicado en el constructor (*Detalles → Folio*, `settings.folioItem`); si no se indicó, la
pregunta cuyo ID o texto diga «folio». Desde `admin.html` → Casos cada fila enlaza directo a su edición.
Un caso aún en la cola sin conexión de una tablet no aparece hasta que se sube.

## Reglas

| | |
|---|---|
| Quién corrige | Responsable, colegas con rol `editor`, administración. Los `viewer` y visores heredados solo miran. |
| No se corrige | Consentimiento, tareas cognitivas, audio, archivos. |
| Ítems privados (traspaso) | Ocultos hasta pedir verlos; no se buscan en la lista. |
| `showIf` / «Otro, ¿cuál?» | Lo que deja de corresponder por la corrección se vacía y se avisa al revisar (igual que al responder). |
| Dos personas a la vez | La segunda no puede guardar sobre una versión que no vio. |
| Retiro de consentimiento | Borra también las correcciones y cierra la respuesta a nuevas. |

## Datos

`responses/<encuesta>/edits/<responseId>`, un documento por respuesta corregida, **solo de agregar** (`firestore.rules`):

```
{ surveyId, responseId, n, updatedAt,
  edits: { e1: { by, at, reason, note, surveyRevision, changes: { <itemId>: { from, to } } }, e2: … } }
```

Las reglas exigen: autor = cuenta que guarda, hora del servidor, un solo `e<n>` nuevo por guardado, anteriores
intactos, motivo válido, sin tocar el ítem de consentimiento (`settings.consent.itemId`). Volver un valor al original
es otra corrección, no un borrado. `to: null` = se dejó vacía. Lógica pura en `js/edits.js` (probada en `tests/edits.test.mjs`).

## Dónde se ve

- `admin.html`: usa los valores corregidos; marca «✎» en indicadores, Casos (con filtro) y Variables. La casilla *usar
  respuestas originales* muestra y exporta lo registrado.
- **CSV**: `is_edited`, `answers_version` (`corregida` | `original`), `edit_count`, `edited_items`, `edited_at`.
- **CSV correcciones (bitácora)**: una fila por valor corregido — antes, después, original, quién, cuándo, motivo, nota.
- **JSON crudo**: `answers` (corregidas), `originalAnswers`, `edits`. CSV de dispositivos y manifiesto de audios: `is_edited`.
- `viewer.html`: el replay muestra lo que ocurrió (valores originales) y señala lo corregido después.
- La detección de duplicados usa siempre las respuestas registradas, para que corregir una copia no reviva a la otra.

**Ojo:** lo que lea `entries/` directamente (p. ej. fabest por REST) recibe los originales; para ver las correcciones
debe leer también `edits/`. Si las reglas nuevas no están desplegadas, el editor queda en solo lectura y el panel avisa.
