"""Local Edge checks for the extension's packaged webview. No model requests."""

import asyncio
import subprocess
from pathlib import Path

import pytest
from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "editors/vscode"


@pytest.fixture
async def editor_panel():
    renderer = """
const {renderPanel}=require('./src/panel');
const webview={cspSource:'https://pilotpatch.test',asWebviewUri:value=>value};
const Uri={joinPath:(_,directory,name)=>'https://pilotpatch.test/'+name};
process.stdout.write(renderPanel(webview,'extension',Uri));
"""
    rendered = (
        await asyncio.to_thread(
            subprocess.run,
            ["node", "-e", renderer],
            cwd=EXTENSION,
            check=True,
            capture_output=True,
            encoding="utf-8",
        )
    ).stdout
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            channel="msedge", headless=True, chromium_sandbox=True
        )
        page = await browser.new_page(viewport={"width": 360, "height": 1100})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        await page.add_init_script("""
window.panelMessages=[];
window.acquireVsCodeApi=()=>({getState:()=>null,setState:value=>{window.draft=value;},
postMessage:value=>window.panelMessages.push(value)});
""")

        async def route(request):
            name = request.request.url.rsplit("/", 1)[-1]
            if name in {"panel.css", "panel.js"}:
                await request.fulfill(
                    body=(EXTENSION / "media" / name).read_text(encoding="utf-8"),
                    content_type="text/css" if name.endswith("css") else "text/javascript",
                )
            else:
                await request.fulfill(body=rendered, content_type="text/html")

        await page.route("https://pilotpatch.test/**", route)
        await page.goto("https://pilotpatch.test/")
        yield page, errors
        assert not errors
        await browser.close()


async def publish(page, **overrides):
    state = dict(
        type="state",
        phase="idle",
        message="Ready when you are.",
        busy=False,
        workspace="Sample project",
        project="C:\\Work\\Sample project",
        configured=True,
        trusted=True,
        remote=False,
        activity=[],
    )
    state.update(overrides)
    await page.evaluate("value => window.postMessage(value, '*')", state)
    await page.wait_for_timeout(50)


@pytest.mark.browser
async def test_coding_shortcuts_preserve_drafts_and_never_submit(editor_panel):
    page, _ = editor_panel
    await page.set_viewport_size({"width": 350, "height": 660})
    await publish(page, verified=True, workOnly=True, message="")
    assert await page.get_by_text("Work only", exact=True).is_visible()
    (ROOT / "artifacts").mkdir(exist_ok=True)
    await page.screenshot(path=str(ROOT / "artifacts/pilotpatch-start.png"))
    prompt = page.locator("#prompt")
    await prompt.fill("Add CSV export")
    await page.locator('[data-action="plan"]').click()
    assert (await prompt.input_value()).endswith("Add CSV export")
    assert await page.locator("#mode").input_value() == "plan"
    await prompt.fill("/ex")
    await prompt.press("Enter")
    assert await page.locator("#mode").input_value() == "read-only"
    assert (await prompt.input_value()).startswith("Explain")
    preset = dict(id="c" * 32, action="tests")
    await prompt.fill("Cover missing dates")
    for _ in range(2):
        await publish(page, verified=True, preset=preset)
    assert (await prompt.input_value()).count("Add focused tests") == 1
    assert (await prompt.input_value()).endswith("Cover missing dates")
    assert await page.locator("#mode").input_value() == "approve"
    assert not await page.evaluate("window.panelMessages.some(m=>m.type==='chat')")


@pytest.mark.browser
async def test_plan_code_copy_and_repair_are_user_initiated(editor_panel):
    page, _ = editor_panel
    await page.set_viewport_size({"width": 380, "height": 800})
    turn = dict(
        id="a" * 32,
        plan=True,
        surface="work",
        user="Plan a fix for missing dates",
        progress=["[1] Copilot requested read_file"],
        reply="Handle empty dates before parsing.\n```python\nif not date:\n    return None\n```",
    )
    await publish(page, chat=[turn], verified=True, message="")
    await page.get_by_text("Copy code").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == dict(
        type="copy-reply", id=turn["id"], text="if not date:\n    return None"
    )
    await page.get_by_text("Implement plan").click()
    assert (await page.locator("#prompt").input_value()).startswith("Implement")
    assert not await page.evaluate("window.panelMessages.some(m=>m.type==='chat')")
    await page.locator("#prompt").fill("")
    turn.update(
        plan=False,
        reviewStatus="applied",
        user="Fix empty dates and add tests",
        checks=[dict(exit_code=1, current=True, name="unit", output="Expected None, got ''")],
    )
    await publish(page, chat=[turn], verified=True, message="")
    await page.screenshot(path=str(ROOT / "artifacts/pilotpatch-check.png"))
    await page.get_by_text("Fix failed check", exact=True).click()
    assert await page.evaluate("window.panelMessages.at(-1)") == dict(
        type="attach-check", id=turn["id"], check=0
    )
    turn["checks"] = [
        dict(exit_code=1, current=False, name="unit"),
        dict(exit_code=0, current=True, name="unit"),
    ]
    await publish(page, chat=[turn], verified=True, message="")
    assert await page.get_by_text("1 check passed", exact=True).is_visible()
    assert not await page.get_by_text("Fix failed check", exact=True).is_visible()


@pytest.mark.browser
async def test_additional_checks_require_a_full_draft(editor_panel):
    page, _ = editor_panel
    await page.set_viewport_size({"width": 320, "height": 560})
    approval = dict(
        id="f" * 32,
        review=True,
        checks=["unit", "lint"],
        files=[dict(id=i, path=f"file{i}.py", kind="modified", diff="+test") for i in range(2)],
    )
    await publish(page, busy=True, verified=True, operation="chat", approval=approval)
    lint = page.get_by_role("checkbox", name="lint")
    await lint.check()
    box = page.get_by_role("checkbox", name="Include file1.py")
    await box.uncheck()
    assert await lint.is_disabled()
    await box.check()
    await page.get_by_role("button", name="Apply 2 files").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == dict(
        type="review-apply", id=approval["id"], files=[0, 1], checks=[1]
    )


@pytest.mark.browser
async def test_returning_user_checks_without_sending_and_starts_coding(editor_panel):
    page, _ = editor_panel
    await page.set_viewport_size({"width": 350, "height": 715})
    await publish(page, setupFiles=True, workOnly=True, message="")
    (ROOT / "artifacts").mkdir(exist_ok=True)
    await page.screenshot(path=str(ROOT / "artifacts/pilotpatch-connect.png"))
    await page.get_by_text("Edge setup and pairing", exact=True).click()
    await page.get_by_role("button", name="Copy pairing file path").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == {"type": "copy-pairing"}
    prompt = page.locator("#prompt")
    await prompt.fill("Add validation")
    await page.get_by_role("button", name="Check readiness").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == {"type": "status"}
    await publish(page, busy=True, operation="status", stage="account", setupFiles=True)
    assert await page.locator("#connection-steps .current").inner_text() == "Sign-in"
    assert not await page.get_by_text("Reply", exact=True).is_visible()
    await publish(page, ready=True, destination="work", checkedAt=1800000000000)
    assert await page.get_by_text("Chat controls ready", exact=False).is_visible()
    assert not await page.get_by_text("Reply verified", exact=False).is_visible()
    assert await prompt.input_value() == "Add validation"
    assert await prompt.evaluate("p => document.activeElement === p")
    assert await page.get_by_role("button", name="Test connection", exact=True).is_visible()
    assert not await page.evaluate("window.panelMessages.some(m=>m.type==='chat')")
    await page.get_by_role("button", name="Check again").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == {"type": "status"}


@pytest.mark.browser
async def test_panel_empty_setup_then_keyboard_submission(editor_panel):
    page, _ = editor_panel
    assert not await page.get_by_role("button", name="Send", exact=True).is_visible()
    await publish(page)
    task = 'Fix "login"; $(whoami) & echo x\nAdd tests.'
    await page.get_by_label("Ask a question or request a change").fill(task)
    await page.get_by_text("Permissions and preview", exact=True).click()
    await page.get_by_label("Permissions").select_option("read-only")
    await page.get_by_label("Preview only").check()
    await page.get_by_label("Ask a question or request a change").press("Control+Enter")
    message = await page.evaluate("window.panelMessages.at(-1)")
    assert message == dict(type="chat", prompt=task, mode="read-only", dryRun=True)
    assert await page.get_by_role("button", name="Send", exact=True).is_disabled()


@pytest.mark.browser
async def test_panel_attaches_editor_context_and_links_to_recorded_source(editor_panel):
    page, _ = editor_panel
    await publish(page)
    await page.get_by_role("button", name="Attach active editor").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == {"type": "attach-active"}
    attachment = dict(path="src/app.py", start=3, end=7)
    await publish(page, attachments=[attachment])
    await page.get_by_role("button", name="Remove src/app.py:3–7").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == {"type": "detach", "file": 0}
    await page.get_by_text("Permissions and preview", exact=True).click()
    await page.get_by_label("Permissions").select_option("plan")
    await page.get_by_label("Ask a question or request a change").fill("Plan this change")
    await page.get_by_role("button", name="Send", exact=True).click()
    message = await page.evaluate("window.panelMessages.at(-1)")
    assert message == dict(type="chat", prompt="Plan this change", mode="plan", dryRun=False)
    identifier = "a" * 32
    await publish(
        page,
        chat=[
            dict(
                id=identifier,
                user="Check this",
                reply="A check failed.",
                locations=[dict(path="src/app.py", line=3)],
                checks=[dict(exit_code=1, name="unit", output="Assertion failed")],
            )
        ],
    )
    assert await page.get_by_text("Assertion failed", exact=True).is_visible()
    await page.get_by_role("button", name="src/app.py:3").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == dict(
        type="open-source", id=identifier, file=0
    )


@pytest.mark.browser
async def test_panel_safe_text_running_stop_and_error_states(editor_panel):
    page, _ = editor_panel
    await publish(page)
    await page.get_by_role("button", name="Open Edge setup").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == {"type": "edge-setup"}
    await publish(page, workspace='<img src=x onerror="alert(1)">')
    assert await page.locator("#workspace-name").inner_text() == '<img src=x onerror="alert(1)">'
    assert await page.locator("#workspace-name img").count() == 0
    await publish(page, phase="running", busy=True, message="Review approvals in terminal.")
    assert await page.get_by_role("button", name="Send", exact=True).is_disabled()
    await page.get_by_role("button", name="Stop", exact=True).click()
    assert await page.evaluate("window.panelMessages.at(-1)") == {"type": "stop"}
    await publish(page, phase="error", message="Backend Python was not found.")
    assert "Backend Python" in await page.get_by_role("status").inner_text()


@pytest.mark.browser
async def test_panel_guides_first_setup_and_hides_steps_after_verified_reply(editor_panel):
    page, _ = editor_panel
    await publish(page, project="", workspace="", configured=False)
    assert await page.get_by_role("button", name="Open folder").is_visible()
    await publish(page, configured=False)
    assert await page.get_by_role("button", name="Select installed Python").is_visible()
    await publish(page, prepared=True)
    await page.get_by_role("button", name="Copy pairing file path").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == {"type": "copy-pairing"}
    assert await page.get_by_role("button", name="Test connection").is_visible()
    await publish(page, prepared=True, verified=True)
    assert not await page.get_by_role("button", name="Copy pairing file path").is_visible()


@pytest.mark.browser
async def test_connection_test_explains_blocked_run_and_releases_preserved_draft(editor_panel):
    page, _ = editor_panel
    await publish(page)
    prompt = page.get_by_label("Ask a question or request a change")
    await prompt.fill("Give me an overview of the codebase")
    await publish(page, phase="running", busy=True, operation="probe")
    assert await page.get_by_role("button", name="Connection test running…").is_disabled()
    await page.get_by_role("button", name="Stop connection test").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == {"type": "stop"}
    await publish(page, phase="finished", verified=True)
    assert await page.get_by_role("button", name="Send", exact=True).is_enabled()
    assert await prompt.input_value() == "Give me an overview of the codebase"


@pytest.mark.browser
async def test_panel_responsive_layout_and_screenshot(editor_panel):
    page, _ = editor_panel
    await publish(
        page,
        verified=True,
        chat=[
            dict(
                id="1",
                user="How does a new game start?",
                reply="## Starting a game\n- `app.py` loads the game settings.\n"
                "- `game.py` resets the board and waits for the first jump.",
            )
        ],
    )
    await page.get_by_label("Ask a question or request a change").fill("Where is gravity set?")
    for width in [320, 768, 1024, 1440]:
        await page.set_viewport_size({"width": width, "height": 1100})
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    await page.set_viewport_size({"width": 360, "height": 1100})
    (ROOT / "artifacts").mkdir(exist_ok=True)
    await page.screenshot(path=str(ROOT / "artifacts/pilotpatch-panel.png"), full_page=True)


@pytest.mark.browser
async def test_conversation_shows_reply_and_requests_explicit_approval_in_panel(editor_panel):
    page, _ = editor_panel
    await publish(page, verified=True)
    prompt = page.get_by_label("Ask a question or request a change")
    await prompt.fill("How does the jump work?")
    await page.get_by_role("button", name="Send", exact=True).click()
    await publish(
        page,
        busy=True,
        operation="chat",
        verified=True,
        approval=dict(id="a" * 32, source=True, message="Share selected files?"),
    )
    assert await prompt.input_value() == "How does the jump work?"
    await page.get_by_role("button", name="Share and send").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == dict(
        type="decision",
        id="a" * 32,
        approved=True,
    )
    turn = dict(id="1", user="How does the jump work?")
    await publish(page, chat=[turn], busy=True, verified=True, operation="chat")
    assert await prompt.input_value() == ""
    await publish(
        page,
        chat=[turn],
        busy=True,
        operation="chat",
        approval=dict(id="b" * 32, review=True, message="Polish the layout", diff="+.hero {}"),
    )
    assert "+.hero {}" in await page.get_by_label("Proposed change").inner_text()
    await page.get_by_role("button", name="Apply changes").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == dict(
        type="decision",
        id="b" * 32,
        approved=True,
    )
    await publish(
        page, chat=[dict(turn, reply="## Jump\n- See `bird.py`.\n<img src=x>")], verified=True
    )
    log = page.get_by_role("log")
    assert await log.get_by_role("heading", name="Jump").is_visible()
    assert await log.locator("code").inner_text() == "bird.py"
    assert "<img src=x>" in await log.inner_text()
    assert await log.locator("img").count() == 0
    await prompt.fill("Where is gravity configured?")
    await prompt.press("Control+Enter")
    assert (await page.evaluate("window.panelMessages.at(-1)"))[
        "prompt"
    ] == "Where is gravity configured?"


@pytest.mark.browser
async def test_sidebar_identifies_partial_audit_and_reports_actual_coverage(editor_panel):
    page, _ = editor_panel
    await publish(
        page,
        verified=True,
        chat=[
            dict(
                id="audit",
                user="Audit the codebase",
                reply="A finding from the files supplied.",
                audit=dict(
                    status="partial",
                    reason="step_limit",
                    files_supplied=8,
                    files_discovered=17,
                    files_skipped=0,
                    files_redacted=0,
                ),
            )
        ],
    )
    assert await page.get_by_text("Partial audit · 8 of 17 eligible files supplied").is_visible()
    assert await page.get_by_text("The audit reached the session’s step limit.").is_visible()


@pytest.mark.browser
async def test_file_review_highlights_changes_and_applies_only_selected_files(
    editor_panel, tmp_path
):
    page, _ = editor_panel
    review_id = "c" * 32
    await publish(
        page,
        busy=True,
        operation="chat",
        verified=True,
        approval=dict(
            id=review_id,
            review=True,
            message="Polish the layout",
            files=[
                dict(
                    id=0,
                    path="src/site.css",
                    kind="modified",
                    added=1,
                    removed=1,
                    diff="--- a/src/site.css\n+++ b/src/site.css\n@@ -3 +3 @@\n-old\n+<new>\n",
                ),
                dict(id=1, path="src/site.test.js", kind="added", added=1, removed=0, diff="+test"),
            ],
        ),
    )
    assert await page.get_by_text("src/site.css", exact=True).is_visible()
    assert await page.locator(".diff-added").get_by_text("+<new>", exact=True).is_visible()
    assert await page.locator(".diff-removed").get_by_text("-old", exact=True).is_visible()
    await page.get_by_role("region", name="Review changes").screenshot(path=tmp_path / "review.png")
    await page.get_by_role("button", name="Open diff for src/site.css").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == dict(
        type="review-open",
        id=review_id,
        file=0,
    )
    await page.get_by_role("checkbox", name="Include src/site.test.js").uncheck()
    await page.get_by_role("button", name="Apply 1 file").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == dict(
        type="review-apply",
        id=review_id,
        files=[0],
    )


@pytest.mark.browser
async def test_review_one_change_and_preview_terminal_before_sharing(editor_panel):
    page, _ = editor_panel
    source = dict(
        id="a" * 32,
        source=True,
        terminal=dict(
            name="PowerShell",
            cwd=".",
            command="pytest",
            output="<failure>",
            exit_code=1,
        ),
    )
    await publish(page, busy=True, approval=source)
    assert "<failure>" in await page.get_by_label("Terminal evidence").inner_text()
    review_id = "b" * 32
    file = dict(
        id=0,
        path="app.py",
        kind="modified",
        hunks=["@@ -1 +1 @@", "@@ -9 +9 @@"],
        diff="--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-a\n+b\n@@ -9 +9 @@\n-c\n+d\n",
    )
    await publish(page, busy=True, approval=dict(id=review_id, review=True, files=[file]))
    await page.get_by_role("checkbox", name="Include change 1 in app.py").uncheck()
    assert await page.get_by_text("1 of 1 files selected · 1 partial").is_visible()
    await page.get_by_role("button", name="Apply 1 file").click()
    assert await page.evaluate("window.panelMessages.at(-1)") == dict(
        type="review-apply",
        id=review_id,
        files=[0],
        hunks={"0": [1]},
    )
