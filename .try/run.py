# On GitHub's machine, started by the throwaway workflow: run.py base <n> | rules <n> | phone <name>. Written by _notes/ghtry.
import json, os, re, shlex, shutil, signal, subprocess, sys, time
import xml.etree.ElementTree as ET
HERE = os.path.dirname(os.path.abspath(__file__)); ROOT = os.getcwd(); TMP = os.environ['RUNNER_TEMP']
PLAN = json.load(open(HERE + '/plan.json')); KIND, JOB = sys.argv[1], sys.argv[2] if sys.argv[1] == 'phone' else int(sys.argv[2])
OUT = TMP + '/out'; os.makedirs(OUT, exist_ok=True)
IN_LOG = KIND == 'phone' and PLAN['phones'][JOB]['kind'] == 'kit' and bool(PLAN.get('apps'))
ANSI = re.compile(r'\x1b\[[0-9;?]*[A-Za-z]')
NAMELESS = re.compile(r'error TS(1\d{3}|2304|2305|2307|2393|2451|2503|2552|2662|2663|18004): .*')
SYNTAX = re.compile(r'.*(?:SyntaxError|ParseError|Transform failed|PARSE_ERROR|Unexpected token|Failed to resolve import|Failed to parse source|Cannot find module|does not provide an export named|error TS\d+|error\[E\d+\]|could not compile).*')
BROKEN = re.compile(r'.*(?:ECONNREFUSED|too many clients already|out of shared memory|No space left on device|the database system is (?:starting|shutting)|command not found).*')

WAITED = re.compile(r'(?:Test|Hook) timed out in \d+ ?ms')

def group(cmd, limit, mark, more=False):
    """Runs it as a process group of its own; at the limit the whole group goes, and whatever left the group."""
    log = f'{OUT}/{mark}.log'
    with open(log, 'ab' if more else 'wb') as f:
        p = subprocess.Popen(['bash', '-c', cmd], cwd=ROOT, stdout=f, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                             start_new_session=True, env={**os.environ, 'GHTRY_MARK': mark, 'NO_COLOR': '1', 'FORCE_COLOR': '0'})
        late = False
        try: p.wait(limit)
        except subprocess.TimeoutExpired: late = True
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try: os.killpg(p.pid, sig)
            except ProcessLookupError: break
            time.sleep(1)
        p.wait()
    if KIND == 'phone':   # Gradle's own process stays for the next run; Swift's test process has left the group
        subprocess.run(['pkill', '-9', '-f', 'testing-helper' if sys.platform == 'darwin' else 'GradleDaemon|GradleWorkerMain|KotlinCompileDaemon' if late else 'no such thing'])
    for pid in filter(str.isdigit, os.listdir('/proc') if KIND != 'phone' else []):
        try:
            if f'GHTRY_MARK={mark}'.encode() in open(f'/proc/{pid}/environ', 'rb').read().split(b'\0'): os.kill(int(pid), 9)
        except OSError: pass
    return p.returncode, late, ANSI.sub('', open(log, errors='replace').read())

def line(s, n=170): return re.sub(r'\s+', ' ', str(s or '')).strip()[:n]

def test(cmd, limit, mark):
    """One command. {'how': passed|failed|late|nothing, 'test', 'why', 'passed', 'skipped', 'secs', 'out'}"""
    report = f'{TMP}/{mark}.json'; full = cmd
    vitest = len(re.findall(r'\bvitest\b', cmd)) == 1 and 'vitest run' in cmd and not re.search(r'[|;]\s*\w', re.sub(r"'[^']*'|\"[^\"]*\"", '', cmd))
    if vitest: full += f' --reporter=default --reporter=json --outputFile.json={report}'
    t = time.time(); code, late, out = group(full, limit, mark); r = {'secs': round(time.time() - t), 'code': code, 'out': out, 'test': '', 'why': ''}
    if late: return {**r, 'how': 'late', 'why': f'still running after {limit} s'}
    try: j = json.load(open(report))
    except (OSError, ValueError): j = None
    if j is not None:
        each = [a for f in j['testResults'] for a in f['assertionResults']]
        bad = [a for a in each if a['status'] == 'failed']
        r |= {'passed': sum(a['status'] == 'passed' for a in each), 'skipped': sum(a['status'] in ('pending', 'skipped', 'todo') for a in each)}
        if bad:
            # One that waited out Vitest's own limit says little: another goes first, and alone it counts as timed out.
            bad.sort(key=lambda a: bool(WAITED.search((a.get('failureMessages') or [''])[0])))
            why = [(a.get('failureMessages') or [''])[0] for a in bad]
            return {**r, 'how': 'failed', 'test': line(bad[0]['fullName'] or bad[0]['title']), 'why': line(why[0].split('\n    at ')[0]), 'whys': why, 'bad': len(bad)}
        if code:
            why = next((f['message'] for f in j['testResults'] if f['status'] == 'failed' and f.get('message')), '')
            m = SYNTAX.search(out); e = re.search(r'^\W*(\w*Error: .*)$', out, re.M)
            return {**r, 'how': 'nothing', 'why': line(why or (m and m[0]) or (e and e[1]) or out[-200:])}
        if not r['passed']: return {**r, 'how': 'nothing', 'why': 'no test ran (does -t or the file name match anything?)'}
        return {**r, 'how': 'passed'}
    if not code: return {**r, 'how': 'nothing', 'why': 'Vitest wrote no report'} if vitest else {**r, 'how': 'passed'}
    if vitest: return {**r, 'how': 'nothing', 'why': line((SYNTAX.search(out) or BROKEN.search(out) or [out[-200:]])[0])}
    said = re.search(r'^(?:.*error(?:\[E\d+\]| TS\d+)?: .*|.*(?:✗|×|FAIL|panicked at|not ok).*|.*Error: .*)$', out, re.M)
    return {**r, 'how': 'failed', 'test': line(said[0] if said else out[-170:]), 'why': '', 'whys': [out[-3000:]]}

def say(word, name, rest, **more):
    text = f'RESULT {word} {name}' + (f': {rest}' if rest else '')
    print(text, flush=True)
    if IN_LOG:   # a machine that builds the apps uploads the simulator app alone: its log is what main.py reads
        if more.get('log'):
            with open(f"{OUT}/{more['log']}", errors='replace') as f: kept = ANSI.sub('', f.read())[-3_000_000:]
            print(f"---- {name}: its output\n" + re.sub(r'^(\s*)(::|##\[)', r'\1 \2', kept, flags=re.M) + f'\n---- {name}: end', flush=True); more['log'] = 'job.log'
        print('GHTRY ' + json.dumps({'word': word, 'name': name, 'rest': rest, **more}), flush=True)
    with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as f: f.write(text.replace('<', '&lt;') + '\n\n')
    with open(f'{OUT}/results.jsonl', 'a') as f: f.write(json.dumps({'word': word, 'name': name, 'rest': rest, **more}) + '\n')

def output(**kv):
    with open(os.environ['GITHUB_OUTPUT'], 'a') as f: f.write(''.join(f'{k}={v}\n' for k, v in kv.items()))

git = lambda *a: subprocess.run(['git', *a], cwd=ROOT, check=True, capture_output=True, text=True).stdout

def take_out(rule):
    if 'patch' in rule:
        open(f'{TMP}/p', 'w').write(rule['patch']); git('apply', f'{TMP}/p')
    for e in rule.get('edits', []):
        if 'content' in e: s = e['content']
        else:
            s = open(e['file']).read(); assert s.count(e['find']) == 1; s = s.replace(e['find'], e['replace'])
        open(e['file'], 'w').write(s)

# ---- The phones: one machine builds, runs its tests with nothing taken out, and then takes out its rules one by one
GRADLE_WAIT = re.compile(r'UncompletedCoroutinesError|TimeoutCancellationException|TestTimedOutException|Time limit was exceeded|Timed out waiting')
def nothing(r, why, **more): return {**r, 'how': 'nothing', 'why': line(why, 300), **more}
def failing(r, bad):
    """bad: (test, place, message). The ones that only waited go last, as for the web."""
    bad.sort(key=lambda b: bool(GRADLE_WAIT.search(b[2]))); all = [line(f'{t} ({at}): {why}', 260) for t, at, why in bad]
    return {**r, 'how': 'failed', 'test': all[0], 'why': '', 'whys': [b[2] for b in bad], 'bad': len(bad), 'all': all[:25]}

def gradle(words, limit, mark):
    results = 'apps/android/app/build/test-results'; shutil.rmtree(results, ignore_errors=True)
    t = time.time(); tests = 'testDebug' in words
    code, late, out = group(f"cd apps/android && ./gradlew {words} {'-x :app:hostCore -PtestForks=3 ' if tests else ''}-PcoreAbis=arm64-v8a --continue --console=plain", limit, mark)
    r = {'secs': round(time.time() - t), 'code': code, 'out': out}
    if late: return {**r, 'how': 'late', 'why': f'still running after {limit} s'}
    if m := re.search(r'^e: (?:file://)?(?:\S*/apps/android/)?(.*)$', out, re.M): return nothing(r, m[1], compile=True)
    cases, bad, skipped = [], [], 0
    for d, _, fs in os.walk(results):
        for f in fs:
            if not f.endswith('.xml'): continue
            for c in ET.parse(f'{d}/{f}').getroot().iter('testcase'):
                name = f"{c.get('classname')}.{c.get('name')}"; short = '.'.join([c.get('classname').rsplit('.', 1)[-1], c.get('name')]); own = c.get('classname').rsplit('.', 1)[-1].split('$')[0]
                if c.find('skipped') is not None: skipped += 1; continue
                cases.append(name); fault = c.find('failure') if c.find('failure') is not None else c.find('error')
                if fault is None: continue
                trace = fault.text or ''; at = re.search(rf'\(({own}\.kt:\d+)\)', trace) or re.search(r'at com\.hushos\.\S*\((\w+\.kt:\d+)\)', trace)
                bad.append((short, at[1] if at else '?', (fault.get('message') or trace.split('\n')[0])))
    r |= {'passed': len(cases) - len(bad), 'skipped': skipped}
    if bad: return failing(r, bad)
    if code:
        m = re.search(r'\* What went wrong:\n((?:.+\n){1,3})', out)
        return nothing(r, m[1] if m else out[-300:])
    if not tests: return {**r, 'how': 'passed', 'compiled': True}
    args = shlex.split(words)
    for i, w in enumerate(args[:-1]):   # Gradle only minds when none of several filters finds a test
        want = args[i + 1]
        if w == '--tests' and not any(re.fullmatch(r'(?:.*\.)?' + '.*'.join(map(re.escape, want.split('*'))) + r'(?:[.$\[(].*)?', c) for c in cases): return nothing(r, f'no test ran for {want}')
    return {**r, 'how': 'passed'} if cases else nothing(r, 'no test ran')

LISTED = None
def swift(words, limit, mark):
    global LISTED
    os.environ['SWT_EXPERIMENTAL_MAXIMUM_PARALLELIZATION_WIDTH'] = '3'
    here = 'cd apps/ios/Packages/HushOSKit && '; t = time.time(); r = {'secs': 0}
    code, late, out = group(here + 'swift build --build-tests', limit, mark)
    r |= {'secs': round(time.time() - t), 'built': round(time.time() - t), 'code': code, 'out': out}
    if late: return {**r, 'how': 'late', 'why': f'still compiling after {limit} s'}
    if code:
        m = re.search(r'^(?:/\S*/HushOSKit/)?(\S+\.swift:\d+:\d+: error: .*)$', out, re.M) or re.search(r'^.*error: .*$', out, re.M)
        return nothing(r, (m[1] if m.lastindex else m[0]) if m else out[-300:], compile=True)
    if words == 'compile': return {**r, 'how': 'passed', 'compiled': True}
    if LISTED is None:
        _, _, had = group(here + 'swift test list --skip-build', 300, 'list'); LISTED = re.findall(r'^HushOSKitTests\.\S.*$', had, re.M)
    depth = 0; parts = ['']
    for ch in words:
        depth += (ch in '([') - (ch in ')]')
        if ch == '|' and not depth: parts.append('')
        else: parts[-1] += ch
    for want in parts:
        if LISTED and not any(re.search(want, x) for x in LISTED): return nothing(r, f'no test is called {want}')
    code, late, out = group(here + f'swift test --skip-build --ignore-lock --filter {shlex.quote(words)}', max(20, limit - r['secs']), mark, more=True)
    r |= {'secs': round(time.time() - t), 'code': code, 'out': out}
    bad = [(m[1].strip('"'), m[2], m[3]) for m in re.finditer(r'Test (.+?) recorded an issue(?: with .+?)? at ([\w+.-]+\.swift:\d+)(?::\d+)?: (.*)', out)]
    ran = sum(int(x) for x in re.findall(r'Test run with (\d+) tests?\b.* (?:passed|failed) after', out)); skipped = len(re.findall(r'Test .+ skipped', out))
    r |= {'passed': max(0, ran - skipped - len({b[0] for b in bad})), 'skipped': skipped}
    if late: return {**r, 'how': 'late', 'why': f'still running after {limit} s'}
    if m := re.search(r'^.*(?:Fatal error|unexpected signal|exited with unexpected).*$', out, re.M): return {**nothing(r, m[0]), 'crashed': True}
    if bad: return failing(r, bad)
    if code: return nothing(r, out[-300:])
    return {**r, 'how': 'passed'} if r['passed'] else nothing(r, 'no test ran')

def core_for(what):
    """Where one Mac compiles for two platforms: the core of the one that comes next, in its place."""
    if it := (PLAN.get('cores') or {}).get(what): subprocess.run(it, shell=True, check=True, cwd=ROOT)

def app(which, limit, mark):
    """An app compiled by the very command of the job "Apps on macOS". No test, no signing."""
    core_for(which); t = time.time(); code, late, out = group(PLAN['apps'][which], limit, mark); r = {'secs': round(time.time() - t), 'code': code, 'out': out}
    if not code and not late:
        if which == 'ios':   # packed by ditto, as the real job does: the upload keeps neither links nor which files can run
            os.makedirs(TMP + '/app', exist_ok=True)
            subprocess.run(['ditto', '-c', '-k', '--keepParent', 'apps/ios/DerivedData/Build/Products/Debug-iphonesimulator/HushOS.app', TMP + '/app/HushOS.app.zip'], cwd=ROOT)
        return {**r, 'how': 'passed', 'compiled': True}
    said = re.findall(r'^(?:' + re.escape(ROOT) + r'/)?(\S[^:\n]*:\d+(?::\d+)?: (?:fatal )?error: .*)$', out, re.M) or re.findall(r'^(.*\berror: .*|Undefined symbols.*|ld: .*)$', out, re.M)
    said = [line(x, 300) for x in dict.fromkeys(said)]
    if late: return {**r, 'how': 'late', 'why': f'still compiling after {limit} s'}
    more = [f'and {len(said) - 10} more errors'] if len(said) > 10 else []
    return nothing(r, said[0] if said else out[-300:], compile=True, all=said[:10] + more)

def phone(n, limit, mark):
    kind, words = PLAN['commands'][n].split(': ', 1); return {'android': gradle, 'kit': swift, 'apps': app}[kind](words, limit, mark)

if KIND == 'phone':
    mine = PLAN['phones'][JOB]; base, broken = {}, set()
    count = lambda r: 'compiled' if r.get('compiled') else f"{r['passed']} passed, {r['skipped']} skipped" if 'passed' in r else ''
    # Compiled first and by itself, so that the tests' own time is known.
    t = time.time(); r = gradle(':app:compileDebugUnitTestKotlin', PLAN['baseLimit'], 'compile') if mine['kind'] == 'android' and any('testDebug' in PLAN['commands'][n] for n in mine['base']) else None
    built = round(time.time() - t); of = lambda n: PLAN['commands'][n].split(': ')[0]
    # The apps go first: that they compile is what is waited for.
    for n in sorted(mine['base'], key=lambda n: of(n) != 'apps'):
        if r is None and of(n) == 'kit': core_for('kit'); t = time.time(); r = swift('compile', PLAN['baseLimit'], 'compile'); built = round(time.time() - t); print(f'compiled in {built} s', flush=True)
        if of(n) == 'apps': b = phone(n, PLAN['baseLimit'], f'base-{n}')
        elif r and r['how'] != 'passed': b = r
        else: b = phone(n, PLAN['baseLimit'], f'base-{n}')
        base[n] = b['secs']
        if b['how'] == 'passed' and of(n) == 'apps': say('BUILT', PLAN['shown'][n], 'compiled', secs=b['secs'], n=n, first=True)
        elif b['how'] == 'passed': say('passed', PLAN['shown'][n], f"{count(b)}{'' if b.get('compiled') else f' | after compiling for {built} s'}", secs=b['secs'], n=n, first=True)
        else:
            broken.add(n)
            say('TIMED OUT' if b['how'] == 'late' else 'DID NOT COMPILE' if b.get('compile') else 'CRASHED' if b.get('crashed') else 'FAILED', PLAN['shown'][n], ' | '.join(filter(None, [b.get('test'), b.get('why'), count(b)])),
                secs=b['secs'], n=n, first=True, all=b.get('all'), log=('compile' if b is r else f'base-{n}') + '.log')
    for n in mine['rules']:
        rule = PLAN['rules'][n]; name = rule['name']; t = time.time(); mark = f'rule-{n}'
        if broken & set(rule['commands']): continue
        try:
            take_out(rule); word = None
            for c in rule['commands']:
                r = phone(c, PLAN['limit'] or min(900, 240 + built + 3 * base[c]), mark)
                if r['how'] == 'passed': continue
                if r['how'] == 'late': word, rest = 'TIMED OUT', r['why']
                elif r['how'] == 'nothing': word, rest = 'DID NOT COMPILE' if r.get('compile') else 'CRASHED' if r.get('crashed') else 'DID NOT RUN', r['why']
                elif all(GRADLE_WAIT.search(w) for w in r['whys']): word, rest = 'TIMED OUT', f"only a test's own limit: {r['test']}"
                else: word, rest = 'caught', r['test'] + (f" (and {r['bad'] - 1} more)" if r['bad'] > 1 else '')
                break
            if not word: word, rest = 'NOT CAUGHT', count(r)
            say(word, name, rest, secs=round(time.time() - t), n=n, first=False, log=None if word == 'caught' else mark + '.log')
            if word == 'caught': os.remove(f'{OUT}/{mark}.log')
        except Exception as e: say('DID NOT RUN', name, line(repr(e)), secs=round(time.time() - t), n=n, first=False)
        finally: git('reset', '--hard', '-q'); git('clean', '-fdq')
    sys.exit()

if KIND == 'base':
    good, secs = True, {}
    for n in PLAN['base'][JOB]:
        r = test(PLAN['commands'][n], PLAN['baseLimit'], f'base-{n}'); secs[n] = r['secs']
        count = f"{r['passed']} passed, {r['skipped']} skipped" if 'passed' in r else ''
        if r['how'] == 'passed': say('passed', PLAN['shown'][n], count, secs=r['secs'], n=n)
        else:
            good = False
            say('TIMED OUT' if r['how'] == 'late' else 'FAILED', PLAN['shown'][n], ' | '.join(filter(None, [r['test'], r['why'], count])), secs=r['secs'], n=n, log=f'base-{n}.log')
    output(ok=1 if good else 0, secs=json.dumps(secs))
    sys.exit()

secs = {}
for need in json.loads(os.environ['BASES']).values(): secs |= json.loads(need['outputs'].get('secs') or '{}')
def fresh():
    """The tests' databases go: one migrated by a changed migration, or left by a run that was ended, is no start for the next."""
    q = lambda s: subprocess.run(['psql', os.environ['DATABASE_URL'], '-Atqc', s], capture_output=True, text=True).stdout.split()
    for d in q("select datname from pg_database where datname ~ '^hushos_test_[a-z0-9_]+$'"): q(f'drop database if exists "{d}" with (force)')

def names(files, mark):
    """What only the type checker sees: a rule that left a name or a file nobody has fails its tests for that alone."""
    for pkg in sorted({m[0] for f in files if re.search(r'\.tsx?$', f) and (m := re.match(r'(apps|packages)/[^/]+', f))}):
        if not os.path.exists(f'{pkg}/tsconfig.json'): continue
        info = f"{TMP}/{pkg.replace('/', '-')}.tsbuildinfo"
        _, _, out = group(f'cd {pkg} && bunx tsc --noEmit --incremental --tsBuildInfoFile {info}', 300, mark + '-types')
        if m := NAMELESS.search(out): return line(out[out.rfind('\n', 0, m.start()) + 1:m.end()])

for n in PLAN['jobs'][JOB]:
    rule = PLAN['rules'][n]; name = rule['name']; t = time.time(); mark = f'rule-{n}'
    try:
        take_out(rule)
        files = git('status', '--porcelain', '--no-renames').splitlines(); files = [f[3:] for f in files]
        moved = any('/drizzle/' in f for f in files)
        if moved: fresh()
        word = None
        for c in rule['commands']:
            limit = PLAN['limit'] or min(900, 60 + 3 * secs.get(str(c), 60))
            r = test(PLAN['commands'][c], limit, mark)
            if r['how'] == 'passed': continue
            if r['how'] == 'late': word, rest = 'TIMED OUT', r['why']
            elif r['how'] == 'nothing':
                b = BROKEN.search(r['out'])
                word, rest = ('DID NOT RUN', line(b[0])) if b else ('DID NOT COMPILE', 'no test failed, the run did: ' + r['why'])
            elif all(re.search(r'ReferenceError|SyntaxError', w) for w in r['whys']): word, rest = 'DID NOT COMPILE', r['why']
            elif all(WAITED.search(w) for w in r['whys']): word, rest = 'TIMED OUT', f"only a test's own limit: {r['test']}"
            elif all(BROKEN.search(w) for w in r['whys']): word, rest = 'DID NOT RUN', r['why']
            elif not r.get('bad') and (m := SYNTAX.search(r['out'])): word, rest = 'DID NOT COMPILE', line(m[0])
            elif PLAN['types'] and (bad := names(files, mark)): word, rest = 'DID NOT COMPILE', bad
            else: word, rest = 'caught', r['test'] + (f" (and {r['bad'] - 1} more)" if r.get('bad', 1) > 1 else '')
            break
        if not word: word, rest, r = 'NOT CAUGHT', f"{r.get('passed', 'all')} passed", r
        say(word, name, rest, why=r['why'], secs=round(time.time() - t), test=r['secs'], n=n, log=None if word == 'caught' else mark + '.log')
        if moved or word in ('TIMED OUT', 'DID NOT RUN'): fresh()
        if word == 'caught': os.remove(f'{OUT}/{mark}.log')
    except Exception as e:
        say('DID NOT RUN', name, line(repr(e)), secs=round(time.time() - t), n=n)
    finally: git('reset', '--hard', '-q'); git('clean', '-fdq')
