# Concurso «¿Cuánto sabéis de los novios?»

Juego de preguntas para la boda: los invitados escanean un QR, escriben su nombre y responden desde el móvil, sin descargar nada ni registrarse. Vosotros lo manejáis desde un portátil conectado al proyector.

| Qué | Dirección |
|---|---|
| Invitados (lo que abre el QR) | `https://ismasa.github.io/boda/quiz/` |
| Presentador (proyector y panel) | `https://ismasa.github.io/boda/quiz/host.html` |

## Cerrado hasta el día de la boda

El concurso empieza **cerrado a los invitados**. La dirección es pública (GitHub Pages no permite páginas privadas en una cuenta gratuita), pero quien la abra solo ve «Todavía no está abierto»: no puede entrar ni ver ninguna pregunta, porque las preguntas viven en la base de datos, no en la web.

- **Para probarlo vosotros** con el concurso cerrado: abrid `https://ismasa.github.io/boda/quiz/?prueba`, escribid vuestro nombre y la clave del presentador.
- **Para abrirlo a todos:** panel → **Ajustes** → marcad **Abierto a los invitados** → *Guardar ajustes*. Los móviles que estén mirando la pantalla de «Todavía no está abierto» pasan solos al formulario en unos segundos.
- Mientras está cerrado, el panel lo recuerda abajo, junto al botón de empezar.

Lo que sí es público, como todo el repositorio de la web: el código, las 18 preguntas de ejemplo de `supabase/quiz.sql` y los PDF de `print/`. **Las preguntas que escribáis en el panel no van al repositorio**: solo están en vuestra base de datos de Supabase.

## Cómo funciona por dentro

```
Móviles de los invitados ─┐                      ┌─ Supabase (Postgres, gratis)
                          ├── GitHub Pages ──────┤   · tablas privadas
Portátil del presentador ─┘   (páginas estáticas) └─ · funciones que aplican las reglas
```

- **Las páginas** están en GitHub Pages, junto a la web de la boda (`site/quiz/`).
- **La partida** (jugadores, respuestas, puntos y fase del juego) vive en una base de datos Postgres de **Supabase**. Todos los móviles leen de ahí, así que ven lo mismo a la vez.
- **Sincronización:** cada móvil consulta el estado cada 1,5 s. La cuenta atrás no depende de esa consulta: se calcula con la hora del servidor, así que todos los móviles y el proyector marcan el mismo segundo. El panel del presentador consulta cada segundo.
- **Reglas en el servidor** (`supabase/quiz.sql`): la respuesta correcta no sale del servidor hasta que la reveláis; el servidor pone la hora y calcula los puntos; solo se admite una respuesta por persona y pregunta; las acciones del presentador piden una clave.
- **Puntos:** acertar vale hasta 1.000 puntos; acertar al final del tiempo vale la mitad. Fallar vale 0. Se puede quitar la bonificación por rapidez en Ajustes.
- **Quien llega tarde** puede entrar con la partida empezada y juega desde la pregunta en curso (se puede desactivar en Ajustes).
- **Si se recarga el móvil o se va la cobertura**, el juego sigue donde estaba: el móvil guarda su identificador y se vuelve a conectar solo. Si una respuesta no llega, se reintenta automáticamente.

¿Por qué consultas cada 1,5 s y no «tiempo real» por websockets? El plan gratuito de Supabase Realtime permite 100 mensajes por segundo: cada cambio de pregunta enviado a 150 móviles ya serían 150 mensajes de golpe. Las consultas normales no tienen ese límite en el plan gratuito y se pueden probar tal cual en local.

## Puesta en marcha (unos 15 minutos, una sola vez)

### 1. Crear el proyecto en Supabase

1. Entrad en [supabase.com](https://supabase.com) → **Start your project** → **Continue with GitHub** (con vuestra cuenta de GitHub).
2. **New project**:
   - *Name:* `boda-concurso`
   - *Database password:* pulsad *Generate a password* y guardadla en lugar seguro (para este juego no hace falta, pero Supabase la pide).
   - *Region:* la más cercana, p. ej. *Central EU (Frankfurt)* o *West EU (Paris)*.
   - Plan **Free**.
3. Esperad un par de minutos a que termine de crearse.

### 2. Crear la base de datos del juego

1. En el menú de la izquierda, **SQL Editor** → **New query**.
2. Copiad y pegad **entero** el archivo `supabase/quiz.sql` de este repositorio y pulsad **Run**. Debe terminar con *Success*. Crea las tablas, las reglas y 18 preguntas de ejemplo.
3. **La clave del presentador.** Borrad lo que hay en el editor y escribid esta línea con vuestra clave (mínimo 6 caracteres; mejor una frase que nadie adivine):

   ```sql
   select public.quiz_set_pin('vuestra-clave-aqui');
   ```

   Pulsad **Run**. Debe responder `Clave guardada`. Podéis repetirlo cuando queráis para cambiarla.

### 3. Conectar las páginas con Supabase

1. En Supabase: **Project Settings** (rueda dentada) → **Data API** → copiad la **Project URL** (`https://xxxx.supabase.co`).
2. **Project Settings** → **API Keys** → copiad la **Publishable key** (empieza por `sb_publishable_`). Si vuestro proyecto solo muestra claves antiguas, usad la **anon public**.
3. Abrid `site/quiz/config.js` en GitHub (lápiz ✏️), pegad los dos valores en `supabaseUrl` y `supabaseKey` y guardad (*Commit changes*). En 2-3 minutos se publica solo.

   Estas dos claves son públicas por diseño: cualquiera que abra la web puede verlas. La seguridad está en las reglas del servidor. **Nunca pongáis aquí la *secret key* ni la *service_role*.**

### 4. Probar

1. Abrid `…/quiz/host.html` en el portátil y escribid la clave del presentador.
2. Con dos o tres móviles, abrid `…/quiz/?prueba` (mientras esté cerrado) y entrad con un nombre y la clave; jugad una partida entera.
3. Al acabar, en **Ajustes → Reiniciar y borrar jugadores**.

## Preguntas

Pestaña **Preguntas** del panel. Podéis añadir, editar, reordenar (↑ ↓) y borrar; para cada una: la pregunta, cuatro respuestas, cuál es la correcta, una explicación opcional (se ve al revelar) y el tiempo (por defecto 20 s).

- Las 18 de ejemplo mezclan 7 con datos reales (la fecha de la boda, la tortilla de 1798, la capital de Extremadura, el Guadiana, José Calderón, las bodas de oro y «algo azul») con **11 preguntas sobre vosotros marcadas «por revisar»**: tienen respuestas inventadas para que veáis cómo funciona. Al guardarlas desaparece la marca.
- **Descargar copia** guarda todas en un archivo `.json`; **Importar archivo** las carga desde uno (sustituyendo o añadiendo). Formato:

  ```json
  [
    { "text": "¿Dónde se conocieron?", "answers": ["A", "B", "C", "D"], "correct": 2,
      "explanation": "Opcional", "time_limit": 20 }
  ]
  ```
  (`correct` va de 0 a 3: 0 = primera respuesta.)
- Con una partida en marcha no se pueden editar (para que no cambien a mitad de juego).

## El día de la boda

**Antes**
- **La semana antes, entrad en Supabase y comprobad que el proyecto está activo.** En el plan gratuito, Supabase pausa los proyectos que pasan una semana sin uso. Hay una tarea de GitHub (`quiz-keepalive`) que lo consulta cada 3 días para evitarlo, pero GitHub desactiva esas tareas si el repositorio pasa 60 días sin cambios, así que no os fiéis solo de ella. Si está en pausa: botón **Restore project** y esperad unos minutos.
- Haced un ensayo con varios móviles unos días antes.
- Comprobad la cobertura o el wifi del restaurante: cada móvil necesita internet (consume muy pocos datos).
- Imprimid el cartel y las tarjetas de mesa (`print/quiz/`).
- **Abrid el concurso a los invitados** (Ajustes → Abierto a los invitados) antes de empezar.

**Durante**
- Conectad el portátil al proyector **duplicando la pantalla**, abrid `host.html` y pulsad **Pantalla completa** (o la tecla **F**). En pantalla completa, los botones se esconden a los 3 s; aparecen al mover el ratón.
- La **barra espaciadora** (o → o Intro) hace la acción principal: empezar, revelar, siguiente pregunta, ver ganadores.
- Con **«Revelar sola»** activado, la respuesta se revela al acabar el tiempo o cuando han respondido todos. **+10 segundos** y **Terminar el tiempo** os dan control a mano.
- En **Participantes** podéis sacar a alguien (p. ej. un nombre inapropiado).
- **Jugar otra vez con las mismas personas** pone los puntos a cero sin que tengan que volver a entrar.

**Después**
- **Ajustes → Reiniciar y borrar jugadores** borra los nombres. No se guarda nada más de los invitados.

## Límites y cosas a saber

- **Cuántos jugadores:** hasta 400 nombres por partida. Con el plan gratuito de Supabase debería ir bien con 150-200 móviles a la vez (unas 100-130 consultas pequeñas por segundo), pero **no lo he podido probar contra Supabase de verdad**: las pruebas usan Postgres real en local. El ensayo con vuestros móviles es la prueba de verdad.
- **La URL del QR es fija:** `https://ismasa.github.io/boda/quiz/`. Si cambiáis el nombre de usuario de GitHub o del repositorio, hay que regenerar el QR y el cartel (`npm run quiz:print`).
- **La clave del presentador** se bloquea 10 minutos tras 8 intentos fallidos seguidos.

## Archivos

| Archivo | Qué es |
|---|---|
| `supabase/quiz.sql` | Base de datos, reglas y preguntas de ejemplo (se pega en Supabase) |
| `site/quiz/config.js` | Dirección y clave pública de Supabase |
| `site/quiz/index.html`, `js/guest.js` | Pantalla del móvil |
| `site/quiz/host.html`, `js/host.js` | Proyector y panel del presentador |
| `site/quiz/js/api.js`, `common.js`, `quiz.css` | Conexión, reloj sincronizado, piezas compartidas y estilos |
| `print/quiz/` | QR (PNG 4000 px y SVG), cartel A4 y tarjetas de mesa (PDF) |
| `scripts/make_quiz_qr.py`, `make_quiz_poster.py` | Regeneran el QR y los PDF y comprueban que el QR se lee |
| `tests/quiz/` | Pruebas: `npm run test:quiz` |
| `.github/workflows/quiz-keepalive.yml` | Consulta cada 3 días para que Supabase no pause el proyecto |

## Pruebas

`npm run test:quiz` (necesita `npm install` y Playwright para Python):

1. **Reglas del servidor** (16 pruebas) en Postgres real (PGlite) con `supabase/quiz.sql`, llamando a las funciones con el mismo rol `anon` que usa Supabase: tablas inaccesibles desde la web, respuesta correcta oculta hasta revelar, puntos por rapidez, una sola respuesta, plazo con 1,5 s de margen, clave del presentador y bloqueo, editor de preguntas, reinicio, expulsión, concurso cerrado y 40 respuestas simultáneas.
2. **Navegador** (12 pruebas): presentador y varios móviles en contextos separados, contra un servidor local que imita la API de Supabase. Concurso cerrado y modo prueba; partida completa con 4 móviles (sincronía de la cuenta atrás, revelado automático, clasificación, podio y confeti), incorporación tardía, recarga del móvil, caída de la conexión, expulsión, editor de preguntas (incluidas importación y exportación), ajustes, **30 jugadores simulados respondiendo a la vez** con 2 móviles reales, teclado y pantalla completa, accesibilidad (axe) y móviles de 320 px.
