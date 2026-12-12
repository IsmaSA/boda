"""End-to-end test of the wedding quiz: a presenter and several phones in
separate browser contexts (separate "devices"), plus simulated players over HTTP.

  PORT=8095 node tests/quiz/server.mjs &     # real Postgres behind a Supabase-like API
  python3 tests/quiz/e2e.py

Playwright 1.x (Chromium). Exit code 0 only if every check passes.
"""
import json
import os
import sys
import threading
import time
import traceback
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

BASE = os.environ.get("QUIZ_BASE", "http://localhost:8095")
PIN = "clave-secreta"
KEY = "sb_publishable_TEST-KEY"
AXE = (Path(__file__).resolve().parents[2] / "node_modules/axe-core/axe.min.js").read_text()
SHOTS = Path(os.environ.get("SHOTS", "/tmp/quiz-shots"))
SHOTS.mkdir(parents=True, exist_ok=True)
results = []


def http(path, data=None, method=None):
    req = urllib.request.Request(BASE + path, method=method or ("POST" if data is not None else "GET"),
                                 data=None if data is None else json.dumps(data).encode(),
                                 headers={"Content-Type": "application/json", "apikey": KEY})
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.loads(r.read() or b"null")


def sql(q, params=None):
    return http("/__sql", {"sql": q, "params": params or []})


def rpc(fn, **args):
    return http("/rest/v1/rpc/" + fn, args)


def check(name):
    def deco(fn):
        def run():
            t = time.time()
            try:
                fn()
                results.append((True, name, time.time() - t))
                print(f"  ✓ {name} ({time.time() - t:.1f}s)")
            except Exception:
                results.append((False, name, time.time() - t))
                print(f"  ✗ {name}\n{traceback.format_exc()}")
        return run
    return deco


def axe(page, label):
    page.evaluate(AXE)
    res = page.evaluate("""async () => (await axe.run(document, { resultTypes: ['violations'] })).violations
        .filter(v => ['serious', 'critical'].includes(v.impact)).map(v => v.id + ': ' + v.nodes.map(n => n.target.join(' ')).slice(0, 3).join(', '))""")
    assert not res, f"axe ({label}): {res}"


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch()
        errors = []

        def new_phone(width=390, reduced=False):
            ctx = browser.new_context(viewport={"width": width, "height": 800}, locale="es-ES",
                                      reduced_motion="reduce" if reduced else "no-preference", has_touch=True, is_mobile=True)
            page = ctx.new_page()
            page.on("pageerror", lambda e: errors.append(f"guest: {e}"))
            # the browser logs every failed request; the network test causes those on purpose
            page.on("console", lambda m: errors.append(f"guest console: {m.text}") if m.type == "error" and "Failed to load resource" not in m.text else None)
            return page

        def new_host():
            ctx = browser.new_context(viewport={"width": 1366, "height": 800}, locale="es-ES", accept_downloads=True)
            page = ctx.new_page()
            page.on("pageerror", lambda e: errors.append(f"host: {e}"))
            page.on("console", lambda m: errors.append(f"host console: {m.text}") if m.type == "error" and "Failed to load resource" not in m.text else None)
            page.on("dialog", lambda d: d.accept())
            return page

        def login(host):
            host.goto(BASE + "/quiz/host.html")
            host.fill("#pin", PIN)
            host.click("[data-gate-form] button")
            expect(host.locator("[data-shell]")).to_be_visible()

        def join(page, name):
            page.goto(BASE + "/quiz/")
            page.fill("#name", name)
            page.click("[data-join] button")
            expect(page.locator(".wait__big")).to_contain_text(name)

        def fast_questions(seconds=8, keep=3):
            sql("delete from quiz_questions where position >= $1", [keep])
            sql("update quiz_questions set time_limit = $1", [seconds])

        # ------------------------------------------------------------------
        @check("Not connected yet: the phone says the quiz is not active, the presenter says what is missing")
        def t_unconfigured():
            page = new_phone()
            page.route("**/quiz/config.js", lambda r: r.fulfill(content_type="text/javascript",
                       body="export const config = { supabaseUrl: '', supabaseKey: '', publicUrl: '', pollMs: 1500 };"))
            page.goto(BASE + "/quiz/")
            expect(page.locator(".notice h1")).to_have_text("El concurso todavía no está activo")
            host = new_host()
            host.route("**/quiz/config.js", lambda r: r.fulfill(content_type="text/javascript",
                       body="export const config = { supabaseUrl: '', supabaseKey: '', publicUrl: '', pollMs: 1500 };"))
            host.goto(BASE + "/quiz/host.html")
            expect(host.locator("[data-gate-err]")).to_contain_text("quiz/config.js")
        t_unconfigured()

        # ------------------------------------------------------------------
        @check("Closed to guests: the link only says it is not open; ?prueba + presenter key lets the couple play; opening it in Settings lets everyone in")
        def t_closed():
            http("/__reset")
            sql("update quiz_settings set is_open = false")
            guest = new_phone()
            guest.goto(BASE + "/quiz/")
            expect(guest.locator(".notice h1")).to_have_text("Todavía no está abierto")
            expect(guest.locator("#name")).to_have_count(0)
            axe(guest, "closed notice")
            me = new_phone()
            me.goto(BASE + "/quiz/?prueba")
            expect(me.locator(".join__note")).to_contain_text("Modo prueba")
            me.fill("#name", "Isma")
            me.fill("#preview", "mala")
            me.click("[data-join] button")
            expect(me.locator("[data-err]")).to_have_text("La clave del presentador no es correcta.")
            me.fill("#preview", PIN)
            me.click("[data-join] button")
            expect(me.locator(".wait__big")).to_contain_text("Isma")
            host = new_host()
            login(host)
            expect(host.locator(".ctl__msg")).to_contain_text("Cerrado a los invitados")
            host.click("[data-tab=settings]")
            host.check("[name=open]")
            host.click("[data-settings] button[type=submit]")
            expect(host.locator(".toast")).to_have_text("Ajustes guardados")
            guest.reload()
            expect(guest.locator("#name")).to_be_visible()
            expect(guest.locator("#preview")).to_have_count(0)
            join(guest, "Invitada")
        t_closed()

        # ------------------------------------------------------------------
        @check("Presenter key: wrong key refused; right key opens the panel and survives a reload")
        def t_gate():
            http("/__reset")
            host = new_host()
            host.goto(BASE + "/quiz/host.html")
            host.fill("#pin", "no-es-esta")
            host.click("[data-gate-form] button")
            expect(host.locator("[data-gate-err]")).to_have_text("Clave incorrecta.")
            host.fill("#pin", PIN)
            host.click("[data-gate-form] button")
            expect(host.locator(".lobby__title")).to_have_text("¿CUÁNTO SABÉIS DE LOS NOVIOS?")
            expect(host.locator(".lobby__qr")).to_be_visible()
            assert host.evaluate("document.querySelector('.lobby__qr').naturalWidth") > 0
            host.reload()
            expect(host.locator(".lobby")).to_be_visible()
            axe(host, "host lobby")
        t_gate()

        # ------------------------------------------------------------------
        @check("A whole game with 4 phones: in sync, one answer each, faster = more points, reveal, leaderboard, podium")
        def t_game():
            http("/__reset")
            fast_questions(8, keep=3)
            host = new_host()
            login(host)
            names = ["Lucía", "Pablo", "Carmen", "Íñigo"]
            phones = [new_phone(320 if i == 3 else 390) for i in range(4)]
            # joining, including a repeated name in another case and an empty one
            phones[0].goto(BASE + "/quiz/")
            expect(phones[0].locator(".join__title")).to_have_text("¿CUÁNTO SABÉIS DE LOS NOVIOS?")
            axe(phones[0], "join")
            phones[0].click("[data-join] button")
            expect(phones[0].locator("[data-err]")).to_have_text("Escribe tu nombre o un apodo.")
            for page, n in zip(phones, names):
                join(page, n)
            dup = new_phone()
            dup.goto(BASE + "/quiz/")
            dup.fill("#name", "  lucía ")
            dup.click("[data-join] button")
            expect(dup.locator("[data-err]")).to_contain_text("ya lo tiene otra persona")
            expect(host.locator(".chip")).to_have_count(4)
            expect(host.locator("[data-count]")).to_have_text("4")
            expect(phones[1].locator(".wait__count")).to_have_text("4 personas jugando")
            axe(phones[1], "lobby")

            # question 1: everyone sees the same question and the same countdown
            host.keyboard.press("Space")
            for page in phones:
                expect(page.locator(".q__text")).to_have_text("¿Qué día se casan Ismael y Sara?")
                expect(page.locator(".q__meta span").first).to_have_text("Pregunta 1 de 3")
            expect(host.locator(".sq__text")).to_have_text("¿Qué día se casan Ismael y Sara?")
            time.sleep(0.4)
            secs = [int(pg.locator("[data-secs]").inner_text()) for pg in phones] + [int(host.locator("[data-secs]").inner_text())]
            assert max(secs) - min(secs) <= 1, f"countdowns out of sync: {secs}"
            axe(phones[0], "question")
            axe(host, "host question")
            phones[0].screenshot(path=str(SHOTS / "phone-question.png"))
            host.screenshot(path=str(SHOTS / "host-question.png"))

            correct = sql("select correct from quiz__question_at(0)")[0]["correct"]
            wrong = (correct + 1) % 4
            # answer in order with gaps: Lucía, Pablo (right), Carmen (wrong); Íñigo waits
            phones[0].locator(f"[data-choice='{correct}']").click()
            expect(phones[0].locator(".wait__big")).to_have_text("¡Respuesta enviada!")
            expect(phones[0].locator("[data-choice]")).to_have_count(0)
            time.sleep(1.2)
            phones[1].locator(f"[data-choice='{correct}']").click()
            phones[2].locator(f"[data-choice='{wrong}']").click()
            expect(host.locator("[data-answered]")).to_have_text("3")
            # a second answer straight to the server is refused
            me = phones[0].evaluate("JSON.parse(localStorage.getItem('quiz-player'))")
            again = rpc("quiz_answer", p_player=me["player"], p_token=me["token"], p_q=0, p_choice=wrong)
            assert again["error"] == "already_answered", again
            # while the question is open nothing says whether it was right
            st = rpc("quiz_state", p_player=me["player"], p_token=me["token"])
            assert "correct" not in st["question"] and "points" not in st["me"] and st["me"]["score"] == 0, st
            # last one answers → everyone has answered → automatic reveal
            phones[3].locator(f"[data-choice='{correct}']").click()
            expect(host.locator(".sopt.is-right")).to_have_count(1, timeout=6000)
            expect(phones[0].locator(".res__title")).to_have_text("¡Correcto!")
            expect(phones[2].locator(".res__title")).to_have_text("Incorrecto")
            expect(phones[2].locator(".res__pts")).to_have_text("0 puntos")
            expect(host.locator(".sopt.is-right .sopt__n")).to_have_text("3")
            pts = {r["name"]: r["score"] for r in sql("select name, score from quiz_players")}
            assert pts["Lucía"] > pts["Pablo"] > 0 and pts["Carmen"] == 0, pts
            expect(phones[0].locator(".res__pts")).to_have_text(f"+{pts['Lucía']} puntos")
            axe(phones[0], "reveal")
            axe(host, "host reveal")
            phones[0].screenshot(path=str(SHOTS / "phone-reveal.png"))

            # leaderboard
            host.click("[data-act=leaderboard]")
            expect(phones[2].locator(".lb li")).to_have_count(4)
            expect(phones[0].locator(".lb li").first.locator(".lb__name")).to_have_text("Lucía")
            expect(phones[2].locator(".lb li.is-me .lb__name")).to_have_text("Carmen")
            expect(host.locator(".slb .lb li").first.locator(".lb__name")).to_have_text("Lucía")

            # question 2: nobody answers in time → automatic reveal at the end of the time
            expect(host.locator("[data-primary]")).to_contain_text("Siguiente pregunta")
            host.keyboard.press("Space")
            expect(phones[3].locator(".q__meta span").first).to_have_text("Pregunta 2 de 3")
            sql("update quiz_game set ends_at = now() + interval '2 seconds'")
            expect(phones[3].locator(".wait__big")).to_have_text("¡Se acabó el tiempo!", timeout=6000)
            expect(phones[3].locator("[data-choice]")).to_have_count(0)
            expect(phones[0].locator(".res__title")).to_have_text("Sin respuesta", timeout=8000)

            # question 3 then the end
            expect(host.locator("[data-primary]")).to_contain_text("Siguiente pregunta")
            host.keyboard.press("Space")
            expect(phones[0].locator(".q__meta span").first).to_have_text("Pregunta 3 de 3")
            c3 = sql("select correct from quiz__question_at(2)")[0]["correct"]
            for page in phones:
                page.locator(f"[data-choice='{c3}']").click()
            expect(host.locator(".sopt.is-right")).to_have_count(1, timeout=6000)
            expect(host.locator("[data-primary]")).to_contain_text("Ver a los ganadores")
            host.keyboard.press("Space")
            ranking = sql("select name, score from quiz_players order by score desc, joined_at")
            expect(host.locator(".sfin .pod__col--1 .pod__name")).to_have_text(ranking[0]["name"])
            expect(host.locator(".sfin .pod__col--2 .pod__name")).to_have_text(ranking[1]["name"])
            expect(host.locator("canvas.confetti")).to_have_count(1)
            winner = phones[names.index(ranking[0]["name"])]
            expect(winner.locator(".final__title")).to_have_text("¡Estás en el podio!")
            expect(winner.locator(".final__me")).to_contain_text("1.º")
            time.sleep(2.2)
            host.screenshot(path=str(SHOTS / "host-final.png"))
            winner.screenshot(path=str(SHOTS / "phone-final.png"))
            axe(winner, "final")
            for page in phones:
                assert page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth") <= 0, "horizontal scroll on a phone"

            # play again with the same people
            host.click("[data-act=reset]")
            expect(phones[1].locator(".wait__big")).to_contain_text("Pablo")
            assert all(r["score"] == 0 for r in sql("select score from quiz_players"))
        t_game()

        # ------------------------------------------------------------------
        @check("Late joiner plays from the current question; a reloaded phone carries on where it was")
        def t_late_and_reload():
            http("/__reset")
            fast_questions(20, keep=2)
            host = new_host()
            login(host)
            a = new_phone()
            join(a, "Ana")
            join(new_phone(), "Despistado")  # never answers, so the question stays open
            host.click("[data-primary]")
            expect(a.locator(".q__text")).to_be_visible()
            c = sql("select correct from quiz__question_at(0)")[0]["correct"]
            a.locator(f"[data-choice='{c}']").click()
            expect(a.locator(".wait__big")).to_have_text("¡Respuesta enviada!")
            # reload: no join screen, same answered state
            a.reload()
            expect(a.locator(".wait__big")).to_have_text("¡Respuesta enviada!")
            expect(a.locator("[data-me]")).to_contain_text("Ana")
            late = new_phone()
            late.goto(BASE + "/quiz/")
            expect(late.locator(".join__note")).to_contain_text("ya ha empezado")
            late.fill("#name", "Tardón")
            late.click("[data-join] button")
            expect(late.locator(".q__text")).to_be_visible()
            late.locator(f"[data-choice='{c}']").click()
            host.click("[data-primary]")  # reveal by hand (Despistado has not answered)
            expect(host.locator(".sopt.is-right")).to_have_count(1, timeout=6000)
            expect(late.locator(".res__title")).to_have_text("¡Correcto!")
        t_late_and_reload()

        # ------------------------------------------------------------------
        @check("Connection drops: the phone says it is reconnecting, then catches up on its own")
        def t_network():
            http("/__reset")
            host = new_host()
            login(host)
            a = new_phone()
            join(a, "Bea")
            http("/__fail?on=1")
            expect(a.locator("[data-net]")).to_be_visible(timeout=8000)
            sql("update quiz_game set phase = 'question', q_index = 0, q_total = 18, started_at = now(), ends_at = now() + interval '30 seconds', version = version + 1")
            http("/__fail?on=0")
            expect(a.locator("[data-net]")).to_be_hidden(timeout=10000)
            expect(a.locator(".q__text")).to_have_text("¿Qué día se casan Ismael y Sara?")
            # an answer sent while the server is briefly down is retried automatically
            http("/__fail?on=1")
            c = sql("select correct from quiz__question_at(0)")[0]["correct"]
            a.locator(f"[data-choice='{c}']").click()
            time.sleep(0.6)
            http("/__fail?on=0")
            expect(a.locator(".wait__big")).to_have_text("¡Respuesta enviada!", timeout=6000)
            assert sql("select count(*)::int n from quiz_answers")[0]["n"] == 1
        t_network()

        # ------------------------------------------------------------------
        @check("Participants tab: the presenter removes someone and their phone goes back to the start")
        def t_kick():
            http("/__reset")
            host = new_host()
            login(host)
            a = new_phone()
            join(a, "Nombre Raro")
            host.click("[data-tab=players]")
            row = host.locator("tr", has_text="Nombre Raro")
            expect(row).to_contain_text("Conectado")
            axe(host, "players tab")
            row.locator("[data-kick]").click()
            expect(host.locator("tr", has_text="Nombre Raro")).to_have_count(0)
            expect(a.locator("[data-err]")).to_contain_text("Te has quedado fuera")
            expect(a.locator("#name")).to_be_visible()
        t_kick()

        # ------------------------------------------------------------------
        @check("Question editor: add, edit an example, reorder, delete, export and import a file; locked during a game")
        def t_editor():
            http("/__reset")
            host = new_host()
            login(host)
            host.click("[data-tab=questions]")
            expect(host.locator(".qitem")).to_have_count(18)
            pending = host.locator(".badge").count()
            assert pending >= 8, pending
            axe(host, "questions tab")
            # add
            host.click("[data-q-add]")
            host.click("[data-qsave]")
            expect(host.locator("[data-qerr]")).to_have_text("Escribe la pregunta (máximo 300 caracteres).")
            host.fill("#q-text", "¿Cómo se llama el gato? 🐈")
            for i, t in enumerate(["Ñu", "Pelusa", "Garbanzo", "Michi"]):
                host.fill(f"[name=a{i}]", t)
            host.click("[data-qsave]")
            expect(host.locator("[data-qerr]")).to_have_text("Marca cuál es la respuesta correcta.")
            host.check("[name=correct][value='2']")
            host.select_option("#q-time", "30")
            host.fill("#q-expl", "Garbanzo, por supuesto.")
            axe(host, "question dialog")
            host.click("[data-qsave]")
            expect(host.locator(".qitem")).to_have_count(19)
            last = host.locator(".qitem").last
            expect(last.locator(".qitem__text")).to_have_text("¿Cómo se llama el gato? 🐈")
            expect(last.locator(".is-right")).to_have_text("Garbanzo")
            # edit an example question: the "por revisar" badge goes away
            first_pending = host.locator(".qitem", has=host.locator(".badge")).first
            qid = first_pending.get_attribute("data-qid")
            first_pending.locator("[data-q-edit]").click()
            host.fill("[name=a0]", "En la facultad")
            host.click("[data-qsave]")
            expect(host.locator(f"[data-qid='{qid}'] .badge")).to_have_count(0)
            expect(host.locator(".badge")).to_have_count(pending - 1)
            # reorder: move the new question up one place
            new_id = last.get_attribute("data-qid")
            host.locator(f"[data-qid='{new_id}'] [data-q-up]").click()
            expect(host.locator(".qitem").nth(17)).to_have_attribute("data-qid", new_id)
            # export
            with host.expect_download() as dl:
                host.click("[data-q-export]")
            data = json.loads(Path(dl.value.path()).read_text())
            assert len(data) == 19 and data[17]["text"] == "¿Cómo se llama el gato? 🐈" and data[17]["correct"] == 2, data[17]
            # delete
            host.locator(f"[data-qid='{new_id}'] [data-q-del]").click()
            expect(host.locator(".qitem")).to_have_count(18)
            # import, replacing everything
            f = SHOTS / "preguntas.json"
            f.write_text(json.dumps([{"text": "¿Quién ronca más?", "answers": ["Ismael", "Sara", "El gato", "Nadie"], "correct": 2},
                                     {"text": "¿Playa o montaña?", "answers": ["Playa", "Montaña", "Las dos", "Sofá"], "correct": 3, "time_limit": 15}], ensure_ascii=False))
            host.set_input_files("[data-q-file]", str(f))
            expect(host.locator("[data-importdlg]")).to_be_visible()
            host.click("[data-imp=replace]")
            expect(host.locator(".qitem")).to_have_count(2)
            expect(host.locator(".qitem").first.locator(".qitem__text")).to_have_text("¿Quién ronca más?")
            # locked while playing
            a = new_phone()
            join(a, "Jugador")
            host.click("[data-tab=game]")
            host.click("[data-primary]")
            host.click("[data-tab=questions]")
            expect(host.locator(".warn")).to_contain_text("partida en marcha")
            expect(host.locator("[data-q-add]")).to_be_disabled()
        t_editor()

        # ------------------------------------------------------------------
        @check("Settings: new title shows on phones; no speed bonus gives everyone the same points")
        def t_settings():
            http("/__reset")
            fast_questions(20, keep=1)
            host = new_host()
            login(host)
            host.click("[data-tab=settings]")
            host.fill("#s-title", "¿Quién conoce mejor a los novios?")
            host.uncheck("[name=speed_bonus]")
            host.fill("#s-max", "500")
            host.click("[data-settings] button[type=submit]")
            expect(host.locator(".toast")).to_have_text("Ajustes guardados")
            axe(host, "settings tab")
            a = new_phone()
            a.goto(BASE + "/quiz/")
            expect(a.locator(".join__title")).to_have_text("¿Quién conoce mejor a los novios?")
            join(a, "Rápido")
            b = new_phone()
            join(b, "Lento")
            host.click("[data-tab=game]")
            host.click("[data-primary]")
            c = sql("select correct from quiz__question_at(0)")[0]["correct"]
            a.locator(f"[data-choice='{c}']").click()
            time.sleep(2)
            b.locator(f"[data-choice='{c}']").click()
            expect(b.locator(".res__pts")).to_have_text("+500 puntos", timeout=6000)
            expect(a.locator(".res__pts")).to_have_text("+500 puntos")
        t_settings()

        # ------------------------------------------------------------------
        @check("30 simulated players over HTTP + 2 real phones answering at the same moment: all counted once, ranking consistent")
        def t_load():
            http("/__reset")
            fast_questions(20, keep=2)
            host = new_host()
            login(host)
            real = [new_phone(), new_phone()]
            join(real[0], "Móvil Uno")
            join(real[1], "Móvil Dos")
            with ThreadPoolExecutor(30) as ex:
                bots = list(ex.map(lambda i: rpc("quiz_join", p_name=f"Invitado {i:02d}"), range(30)))
            assert all(b["ok"] for b in bots), bots
            expect(host.locator("[data-count]")).to_have_text("32")
            host.click("[data-primary]")
            expect(real[0].locator(".q__text")).to_be_visible()
            c = sql("select correct from quiz__question_at(0)")[0]["correct"]
            barrier = threading.Barrier(30)

            def bot_play(i):
                barrier.wait()
                choice = c if i % 3 else (c + 1) % 4
                first = rpc("quiz_answer", p_player=bots[i]["player"], p_token=bots[i]["token"], p_q=0, p_choice=choice)
                second = rpc("quiz_answer", p_player=bots[i]["player"], p_token=bots[i]["token"], p_q=0, p_choice=c)
                return first, second
            with ThreadPoolExecutor(30) as ex:
                fut = [ex.submit(bot_play, i) for i in range(30)]
                real[0].locator(f"[data-choice='{c}']").click()
                real[1].locator(f"[data-choice='{(c + 2) % 4}']").click()
                out = [f.result() for f in fut]
            assert all(f["ok"] for f, _ in out), out
            assert all(s["error"] == "already_answered" for _, s in out), out
            expect(host.locator(".sopt.is-right")).to_have_count(1, timeout=8000)
            n = sql("select count(*)::int n, count(distinct player_id)::int d from quiz_answers")[0]
            assert n == {"n": 32, "d": 32}, n
            counts = host.locator(".sopt__n").all_inner_texts()
            assert sum(map(int, counts)) == 32, counts
            right = sql("select count(*)::int n from quiz_answers where correct")[0]["n"]
            assert right == 21, right  # 20 bots (i % 3 != 0) + Móvil Uno
            expect(real[1].locator(".res__title")).to_have_text("Incorrecto")
            host.click("[data-act=leaderboard]")
            expect(host.locator(".slb .lb li")).to_have_count(10)
            top = sql("select max(score)::int s from quiz_players")[0]["s"]
            expect(host.locator(".slb .lb li").first.locator(".lb__score")).to_have_text(str(top))
            expect(host.locator(".slb .lb li").first.locator(".lb__pos")).to_have_text("1")
            # every phone reports a rank consistent with the scores
            for b in bots[:5]:
                s = rpc("quiz_state", p_player=b["player"], p_token=b["token"])
                higher = sql("select count(*)::int n from quiz_players where score > $1", [s["me"]["score"]])[0]["n"]
                assert s["me"]["rank"] == higher + 1, (s["me"], higher)
        t_load()

        # ------------------------------------------------------------------
        @check("Projector: fullscreen hides the panel bar; keyboard drives the game; reduced motion means no confetti")
        def t_projector():
            http("/__reset")
            fast_questions(20, keep=1)
            host = new_host()
            login(host)
            calm = new_phone(reduced=True)
            join(calm, "Tranquila")
            host.keyboard.press("Space")
            expect(host.locator(".sq__text")).to_be_visible()
            host.keyboard.press("Space")  # reveal
            expect(host.locator(".sopt.is-right")).to_have_count(1)
            host.keyboard.press("ArrowRight")  # last question → winners
            expect(host.locator(".sfin")).to_be_visible()
            expect(calm.locator(".final__title")).to_be_visible()
            expect(calm.locator("canvas.confetti")).to_have_count(0)
            host.evaluate("document.body.classList.add('is-fs')")
            expect(host.locator(".h-top")).to_be_hidden()
        t_projector()

        browser.close()
        if errors:
            results.append((False, "no JavaScript errors in any page", 0))
            print("  ✗ JavaScript errors:\n    " + "\n    ".join(errors[:20]))
        else:
            results.append((True, "no JavaScript errors in any page", 0))
            print("  ✓ no JavaScript errors in any page")

    ok = sum(1 for r in results if r[0])
    print(f"\n{ok}/{len(results)} passed")
    sys.exit(0 if ok == len(results) else 1)


if __name__ == "__main__":
    main()
