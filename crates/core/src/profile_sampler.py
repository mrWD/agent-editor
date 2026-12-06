# The sampler Agent Editor loads into a Python service to see which of the
# project's own functions a request spends its time in.
#
# It is named `sitecustomize`, so Python imports it by itself as it starts:
# the editor puts the folder it lies in at the front of PYTHONPATH when the
# user has switched "Profile Python code" on in the Run tab, and never
# otherwise. Nothing in the project is changed, and no rights of an
# administrator are needed: it is a thread of the service's own that looks,
# every few milliseconds, at where every other thread stands.
#
# Only the standard library is used. What is seen is posted to the editor on
# this computer and to nobody else. A request is not marked in any way: the
# editor knows when it sent one, and takes the samples of that time.
#
# With "Trace requests" on as well, the spans of SQLAlchemy's queries are
# given two things more from here: how many rows a query gave back, and a
# hash of the values it went with (see `_ae_mark_queries`).
#
# What a sample keeps is the functions of the project on the stack, from the
# outermost in, and what the thread was doing at its innermost: running the
# project's code, running a library the project called, or waiting.
import os
import sys


def _ae_next_sitecustomize():
    """Another program may have a `sitecustomize` of its own further down the
    path: OpenTelemetry switches its instrumentation on that way. Python
    imports only the first one it finds, which is this one, so the next is
    run from here."""
    here = os.path.dirname(os.path.abspath(__file__))
    for folder in sys.path:
        try:
            if not folder or os.path.abspath(folder) == here:
                continue
            path = os.path.join(folder, "sitecustomize.py")
            if os.path.isfile(path):
                with open(path, "rb") as file:
                    code = compile(file.read(), path, "exec")
                exec(code, {"__name__": "sitecustomize", "__file__": path})
                return
        except Exception:
            return


def _ae_start():
    to = os.environ.get("AE_PROFILE_TO")
    if not to:
        return
    import gc
    import json
    import threading
    import time
    import urllib.request

    root = os.path.abspath(os.environ.get("AE_PROFILE_ROOT") or os.getcwd())
    every = 0.004
    # What is not the project's own though it lies in its folder.
    foreign = (os.sep + "site-packages" + os.sep, os.sep + ".venv" + os.sep, os.sep + "venv" + os.sep,
               os.sep + "node_modules" + os.sep)
    waits = ("selectors.py", "threading.py", "queue.py", "socket.py", "ssl.py", "subprocess.py",
             "connection.py", "popen_fork.py", "base_events.py", "unix_events.py")
    wait_names = ("select", "poll", "wait", "acquire", "sleep", "recv", "recv_into", "accept", "read",
                  "readinto", "get", "join", "_run_once", "control", "result")
    known = {}

    def of_project(filename):
        found = known.get(filename)
        if found is None:
            full = os.path.abspath(filename) if not filename.startswith("<") else filename
            mine = full.startswith(root + os.sep) and not any(part in full for part in foreign)
            found = known[filename] = os.path.relpath(full, root).replace(os.sep, "/") if mine else ""
        return found

    samples = []
    ticks = []
    collections = []
    gc_began = [0]
    lock = threading.Lock()

    def on_gc(phase, info):
        if phase == "start":
            gc_began[0] = time.time_ns()
        elif gc_began[0]:
            with lock:
                collections.append([gc_began[0], time.time_ns() - gc_began[0]])
            gc_began[0] = 0

    gc.callbacks.append(on_gc)

    def look(me):
        now = time.time_ns()
        seen = []
        for ident, frame in sys._current_frames().items():
            if ident == me:
                continue
            code = frame.f_code
            innermost = of_project(code.co_filename)
            if innermost:
                doing = "own"
            elif os.path.basename(code.co_filename) in waits and code.co_name in wait_names:
                doing = "wait"
            else:
                doing = "lib"
            stack = []
            depth = 0
            while frame is not None and depth < 200:
                code = frame.f_code
                path = of_project(code.co_filename)
                if path:
                    stack.append([path, getattr(code, "co_qualname", code.co_name), code.co_firstlineno])
                frame = frame.f_back
                depth += 1
            if stack:
                stack.reverse()
                seen.append([now, doing, stack])
        with lock:
            samples.extend(seen)
            # The time of the processor the whole service has used so far: between two ticks,
            # how busy it was.
            ticks.append([now, time.process_time_ns()])

    def send():
        with lock:
            if not ticks:
                return
            # When this is posted, by the clock here: a container's clock may be off the editor's,
            # and the editor sets the two against each other by this.
            body = {"pid": os.getpid(), "every": every * 1000, "samples": samples[:], "ticks": ticks[:],
                    "collections": collections[:], "now": time.time_ns()}
            del samples[:], ticks[:], collections[:]
        try:
            request = urllib.request.Request(to, data=json.dumps(body).encode(), method="POST",
                                             headers={"Content-Type": "application/json"})
            urllib.request.urlopen(request, timeout=2).close()
        except Exception:
            # The editor is not there, or is busy: what was seen is dropped, and the service goes on.
            pass

    def run():
        me = threading.get_ident()
        sent = time.monotonic()
        while True:
            time.sleep(every)
            try:
                look(me)
                if time.monotonic() - sent >= 0.25:
                    sent = time.monotonic()
                    send()
            except Exception:
                pass

    threading.Thread(target=run, name="ae-profile", daemon=True).start()


def _ae_instrument():
    """With traces switched on as well, OpenTelemetry's instrumentation is started from here.
    Its own way in is a `sitecustomize` too, put first on the path by the command that wraps
    the service, and then this file would never be imported: only one of the two can be first.
    So the editor leaves that command out and asks for the same thing here."""
    if os.environ.get("AE_PROFILE_OTEL") != "1":
        return
    try:
        from opentelemetry.instrumentation.auto_instrumentation import initialize

        initialize()
    except Exception:
        # The packages are not in this environment: the service runs without traces.
        return
    try:
        _ae_mark_queries()
    except Exception:
        pass


def _ae_mark_queries():
    """Two things the instrumentation of SQLAlchemy leaves out of the span of a query, put
    there from here: how many rows the query gave back, and a mark of the values it went with.

    The editor needs them for two findings no trace can make by itself: "the same query with
    the same values was sent again" and "far more rows were read than the answer holds". The
    mark is a hash made here, in the service: the values themselves are never sent anywhere.

    The instrumentation keeps the span of a query on the execution context and ends it in its
    own listener, which it sets on each engine. A listener on the class of all engines runs
    before those, so the span is still open when this one writes to it."""
    try:
        from sqlalchemy import event
        from sqlalchemy.engine import Engine
    except Exception:
        # The service does not use SQLAlchemy: there is nothing to mark.
        return
    import hashlib

    def after(conn, cursor, statement, parameters, context, executemany):
        try:
            span = getattr(context, "_otel_span", None)
            if span is None or not span.is_recording():
                return
            # A driver counts the rows of a statement that gives rows back. Some do not count
            # at all and say -1: then nothing is said.
            rows = getattr(cursor, "rowcount", -1)
            if isinstance(rows, int) and rows >= 0 and getattr(cursor, "description", None) is not None:
                span.set_attribute("db.response.returned_rows", rows)
            mark = hashlib.blake2b(repr(parameters).encode("utf-8", "replace"), digest_size=8)
            span.set_attribute("ae.db.values", mark.hexdigest())
        except Exception:
            pass

    event.listen(Engine, "after_cursor_execute", after)


try:
    _ae_start()
except Exception:
    pass
_ae_instrument()
_ae_next_sitecustomize()
