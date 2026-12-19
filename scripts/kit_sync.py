#!/usr/bin/env python3
"""kit_sync.py - the shared drawn-screen component (kit/) in one place, copied where it is used.

    python3 scripts/kit_sync.py upstream <idrive7-apps checkout>   # refresh kit/runtime, kit/tools, kit/emu from
                                                                    # cauliflowermossgrape/idrive7-apps (MIT); our
                                                                    # patches (kit/PATCHES) are applied again
    python3 scripts/kit_sync.py copy <other repo>                   # copy kit/ (and scripts/kit_sync.py) into another of
                                                                    # our repos (cluster-plus-tuned, fast-maps-cluster)

The canonical copy is this repository's kit/ (str8spir/start-stop-off). kit/runtime is upstream's unchanged; our own
parts are in kit/ours (GPL-3.0). kit/UPSTREAM.md records the upstream commit.
"""
import os, re, shutil, subprocess, sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
KIT = os.path.join(ROOT, 'kit')
# from upstream: (source in idrive7-apps, target in kit/); runtime without its translations (not used by our apps)
FROM_UPSTREAM = [('kit/runtime', 'runtime'), ('kit/emu/web', 'emu/web'), ('kit/tools/hu-stub.js', 'tools/hu-stub.js'),
                 ('kit/tools/preview.js', 'tools/preview.js'), ('kit/tools/kit_harness.js', 'tools/kit_harness.js'),
                 ('kit/tools/emu.js', 'tools/emu.js'), ('LICENSE', 'LICENSE')]
SKIP = ('runtime/locales',)


def copy(src, dst):
    if os.path.isdir(src):
        shutil.rmtree(dst, ignore_errors=True)
        shutil.copytree(src, dst, ignore=shutil.ignore_patterns('.DS_Store', '._*'))
    else:
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy(src, dst)


def patch(path, old, new):
    s = open(path, encoding='utf-8').read()
    if new in s:
        return
    if old not in s:
        raise SystemExit('kit_sync: patch does not apply to %s (upstream changed): %r' % (path, old[:60]))
    open(path, 'w', encoding='utf-8', newline='\n').write(s.replace(old, new, 1))


def apply_patches():
    """Our three small changes to upstream's PC tools (none to kit/runtime)."""
    hs = os.path.join(KIT, 'tools', 'hu-stub.js')
    bg = ("            // str8spir: an app with background work (autostart) gets it here too, as mgu.js gives ctx.background\n"
          "            if (impl.background && !ctx.background) {\n"
          "                try { ctx.background = await impl.background({ app: null, log: ctx.log, settings, signals: ctx.signals, spec, dataDir: out, onPanic: %s }); } catch (e) { log.error('background', e); }\n"
          "            }\n")
    patch(hs, "            try { await impl.start(ctx); }",
          bg % "ctx.onPanic || (() => {})" + "            try { await impl.start(ctx); }")
    patch(hs, "        } : async (impl) => impl.start(ctx);",
          "        } : async (impl) => {\n" + bg % "() => {}" + "            return impl.start(ctx);\n        };")
    patch(os.path.join(KIT, 'tools', 'emu.js'),
          "spawn(PYTHON, [path.join(ROOT, 'kit', 'tools', 'build.py'), id], { cwd: ROOT })",
          "spawn(PYTHON, [path.join(ROOT, 'scripts', 'mgu_build.py'), '--stub-sdk', id], { cwd: ROOT })  /* str8spir: our builder */")


def upstream(src):
    for a, b in FROM_UPSTREAM:
        copy(os.path.join(src, a), os.path.join(KIT, b))
    for s in SKIP:
        shutil.rmtree(os.path.join(KIT, s), ignore_errors=True)
    apply_patches()
    sha = subprocess.check_output(['git', '-C', src, 'rev-parse', 'HEAD'], text=True).strip()
    up = os.path.join(KIT, 'UPSTREAM.md')
    s = open(up, encoding='utf-8').read()
    s = re.sub(r'Commit: `[0-9a-f]+`', 'Commit: `%s`' % sha, s)
    open(up, 'w', encoding='utf-8', newline='\n').write(s)
    print('kit/ refreshed from %s at %s' % (src, sha[:7]))


def copy_to(repo):
    dst = os.path.join(os.path.abspath(repo), 'kit')
    shutil.rmtree(dst, ignore_errors=True)
    shutil.copytree(KIT, dst, ignore=shutil.ignore_patterns('.DS_Store', '._*'))
    copy(os.path.abspath(__file__), os.path.join(os.path.abspath(repo), 'scripts', 'kit_sync.py'))
    print('kit/ copied to %s' % dst)


if __name__ == '__main__':
    if len(sys.argv) != 3 or sys.argv[1] not in ('upstream', 'copy'):
        raise SystemExit(__doc__)
    (upstream if sys.argv[1] == 'upstream' else copy_to)(sys.argv[2])
