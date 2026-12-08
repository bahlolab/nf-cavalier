#!/usr/bin/env node

const fs = require("fs");
const os = require("os");
const path = require("path");
const puppeteer = require("puppeteer");

// Per-call CDP timeout. Puppeteer's default is 180s, which turns a hung renderer
// into a 3 minute stall; fail fast and recover instead.
const PROTOCOL_TIMEOUT_MS = 60000;
// Attempts per variant. Each retry relaunches Chrome after an exponential backoff.
const MAX_ATTEMPTS = 4;
const BACKOFF_BASE_MS = 2000;
const BACKOFF_MAX_MS = 30000;

// Chrome mode. The headless shell is a purpose-built headless binary: far fewer
// processes/threads per instance than full Chrome in new headless mode and no
// crashpad handler, at the cost of slower (software) rendering. Env overrides:
//   IGV_HEADLESS=new           use full Chrome in new headless mode instead
//   IGV_CHROME_ARGS="--a --b"  extra Chrome flags, space separated
let headlessMode = process.env.IGV_HEADLESS === "new" ? "new" : "shell";
const EXTRA_ARGS = (process.env.IGV_CHROME_ARGS || "").split(/\s+/).filter(Boolean);
// Wait for the Save Image dropdown; software rendering and oversubscribed nodes are slow
const DROPDOWN_TIMEOUT_MS = 30000;

// Per-node Chrome cap. Slurm packs many IGV_TO_PNG tasks onto one node; each Chrome is
// ~15-20 processes / 100+ threads, and too many at once starve each other until CDP
// calls time out. Before launching, count this user's running Chrome browsers on the
// node (visible via /proc across Slurm jobs; not if the container uses --pid) and wait
// for a free slot.  Env override: IGV_MAX_NODE_CHROMES.
const MAX_NODE_CHROMES = parseInt(process.env.IGV_MAX_NODE_CHROMES, 10) || 20;
const SLOT_JITTER_MAX_MS = 2000;      // random delay before the first check (avoids thundering herd)
const SLOT_CHECK_INTERVAL_MS = 5000;  // sleep between checks
const SLOT_MAX_WAIT_MS = 10 * 60000;  // give up after this long

async function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

// Reject if promise doesn't settle in ms (for calls that may hang on a wedged Chrome)
function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Count this user's Chrome *browser* processes on this node: executable name contains
// "chrome", excluding child processes (--type=...) and the crashpad handler.
function listNodeChromes() {
    const uid = process.getuid();
    const found = [];
    for (const pid of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(pid)) continue;
        try {
            if (fs.statSync(`/proc/${pid}`).uid !== uid) continue;
            // Chrome rewrites the cmdline of forked children into one space-separated
            // string (no NULs), so normalise to a single string before parsing.
            const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
            const exe = path.basename(cmd.split(" ")[0] || "");
            if (exe.includes("chrome") && !exe.includes("crashpad") && !/(^|\s)--type=/.test(cmd)) {
                found.push({ pid, cmd });
            }
        } catch (_) { /* process exited while scanning */ }
    }
    return found;
}

function countNodeChromes() {
    return listNodeChromes().length;
}

// What was counted (pid + trimmed command line), to debug unexpected counts
function describeNodeChromes(list) {
    return list.map(c => `      ${c.pid} ${c.cmd.length > 110 ? c.cmd.slice(0, 110) + "…" : c.cmd}`).join("\n");
}

// Block until fewer than MAX_NODE_CHROMES browsers are running on this node.
// Exits with an error if no slot frees up within SLOT_MAX_WAIT_MS.
async function waitForNodeSlot() {
    await sleep(Math.random() * SLOT_JITTER_MAX_MS);
    const start = Date.now();
    let lastLog = 0;
    for (;;) {
        const found = listNodeChromes();
        const running = found.length;
        const waited = Date.now() - start;
        if (running < MAX_NODE_CHROMES) {
            if (waited > SLOT_JITTER_MAX_MS) {
                console.log(`   Chrome slot free after ${(waited / 1000).toFixed(0)}s ` +
                            `(${running}/${MAX_NODE_CHROMES} running on node)`);
            }
            return;
        }
        if (waited >= SLOT_MAX_WAIT_MS) {
            console.error(
                `ERROR: gave up after ${(SLOT_MAX_WAIT_MS / 60000).toFixed(0)} min waiting for a free ` +
                `Chrome slot on ${os.hostname()}: ${running} Chrome browsers already running as this ` +
                `user (limit ${MAX_NODE_CHROMES}). Other IGV_TO_PNG tasks packed on this node are ` +
                `probably using them. Lower maxForks for IGV_TO_PNG, or raise the limit with ` +
                `IGV_MAX_NODE_CHROMES if the node can take more. Check for leaked chrome processes ` +
                `with: ps -u $USER -o pid,etime,cmd | grep '[c]hrome'`);
            process.exit(1);
        }
        if (Date.now() - lastLog >= 60000 || lastLog === 0) {
            console.log(`   Waiting for a Chrome slot: ${running}/${MAX_NODE_CHROMES} running on node ` +
                        `(${(waited / 1000).toFixed(0)}s waited); counted:\n${describeNodeChromes(found)}`);
            lastLog = Date.now();
        }
        await sleep(SLOT_CHECK_INTERVAL_MS);
    }
}

// Host load snapshot, logged to help distinguish node contention from bad data.
function diag() {
    const load = os.loadavg()[0].toFixed(1);
    const freeGB = (os.freemem() / 2 ** 30).toFixed(1);
    return `load1=${load} cpus=${os.cpus().length} freeMem=${freeGB}GB`;
}

// ---------------------------------------------------------------------------
// robust wait-for-PNG helper
// ---------------------------------------------------------------------------
async function waitForPNG(dir, timeout = 30000) {
    const targetFile = 'igvjs.png';
    const filePath = path.join(dir, targetFile);
    const start = Date.now();
    const minSize = 1000; // Minimum 1KB to be considered valid

    while (Date.now() - start < timeout) {
        if (fs.existsSync(filePath)) {
            // Wait a bit more to ensure write is complete
            await sleep(500);
            const stats = fs.statSync(filePath);
            if (stats.size > minSize) {
                return targetFile;
            }
            console.log(`   ⚠ PNG exists but too small (${stats.size} bytes), waiting...`);
        }
        await sleep(100);
    }

    return null;
}

// ---------------------------------------------------------------------------

(async () => {

    const outDir = ".";
    const input = process.argv[2];
    const prefix = process.argv[3] || "";

    const viewportWidth  = process.argv[4] ? parseInt(process.argv[4], 10) : 800;
    const viewportHeight = process.argv[5] ? parseInt(process.argv[5], 10) : 800;
    const scaleFactor    = process.argv[6] ? parseFloat(process.argv[6]) : 2;

    if (!input) {
        console.error("Usage: export_igv_png.js <report.html> [prefix] [width] [height] [scale]");
        process.exit(1);
    }

    fs.mkdirSync(outDir, { recursive: true });

    // -----------------------------------------------------------------------
    //   Browser lifecycle: open (launch + load report) / close
    // -----------------------------------------------------------------------
    async function launchBrowser() {
        await waitForNodeSlot();
        const opts = {
            headless: headlessMode,
            executablePath: process.env.CHROMIUM_PATH || undefined,
            protocolTimeout: PROTOCOL_TIMEOUT_MS,
            defaultViewport: {
                width: viewportWidth,
                height: viewportHeight,
                deviceScaleFactor: scaleFactor
            },
            args: [
                "--no-sandbox",
                "--disable-setuid-sandbox",
                "--allow-file-access-from-files",
                "--disable-dev-shm-usage",  // Helps with shared memory issues
                ...EXTRA_ARGS
            ]
        };
        try {
            return await puppeteer.launch(opts);
        } catch (err) {
            if (headlessMode !== "shell") throw err;
            // headless shell binary missing/unusable: fall back to full Chrome, once
            console.error(`   ⚠ headless shell launch failed (${err.message.split("\n")[0]}); falling back to new headless`);
            headlessMode = "new";
            return await puppeteer.launch({ ...opts, headless: "new" });
        }
    }

    async function openPage() {
        const browser = await launchBrowser();

        try {
            const page = await browser.newPage();
            page.on('console', msg => console.log('BROWSER LOG:', msg.text()));

            // Enable downloads
            const client = await page.target().createCDPSession();
            await client.send("Page.setDownloadBehavior", {
                behavior: "allow",
                downloadPath: path.resolve(outDir)
            });

            console.log("Loading page:", input, `(${diag()}; headless=${headlessMode} extra=[${EXTRA_ARGS}])`);
            await page.goto(`file:${path.resolve(input)}`, {
                waitUntil: "networkidle0",
                timeout: 120000
            });

            // ---- WAIT FOR VARIANT TABLE ----
            console.log("Waiting for variant table…");
            await page.waitForFunction(() => {
                const table = document.querySelector("#variant_table");
                return table && table.querySelectorAll("tr").length > 1;
            }, { timeout: 60000 });
            console.log("Variant table detected.");

            return { browser, page };
        } catch (err) {
            await closeBrowser(browser);
            throw err;
        }
    }

    async function closeBrowser(browser) {
        if (!browser) return;
        try {
            await withTimeout(browser.close(), 10000, "browser.close");
        } catch (_) {
            // wedged; kill the whole Chrome process group (Chrome is launched detached,
            // so its pid is the group leader) to avoid orphaned renderers
            const pid = browser.process()?.pid;
            try { if (pid) process.kill(-pid, "SIGKILL"); } catch (_) { /* already gone */ }
            try { browser.process()?.kill("SIGKILL"); } catch (_) { /* ignore */ }
        }
    }

    let ctx = await openPage();

    // Extract variants list inside page
    const variants = await ctx.page.evaluate(() => {
        const rows = [...document.querySelectorAll("#variant_table tr")];
        return rows
            .map((row, idx) => {
                const tds = row.querySelectorAll("td");
                if (tds.length < 4) return null;
                return {
                    rowIndex: idx,
                    id: tds[3].innerText.trim()
                };
            })
            .filter(v => v && v.id !== "");
    });

    console.log(`Found ${variants.length} variants.`);

    // -----------------------------------------------------------------------
    //   FUNCTION: Trigger Save → Save as PNG (single attempt; caller retries)
    // -----------------------------------------------------------------------
    async function savePNG(variantID) {
        const { page } = ctx;

        await page.evaluate(() => {
            const root = document.querySelector("#igvDiv").shadowRoot;
            const btn = root.querySelector('div[title="Save Image"]');
            ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach(ev =>
                btn.dispatchEvent(new Event(ev, { bubbles: true, composed: true }))
            );
        });

        await page.waitForFunction(() => {
            const root = document.querySelector("#igvDiv").shadowRoot;
            return !!root.querySelector(".igv-ui-dropdown");
        }, { timeout: DROPDOWN_TIMEOUT_MS });

        await page.evaluate(() => {
            const root = document.querySelector("#igvDiv").shadowRoot;
            const pngItem = [...root.querySelectorAll(".igv-ui-dropdown div div")]
                .find(el => el.textContent.trim() === "Save as PNG");

            ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach(ev =>
                pngItem.dispatchEvent(new Event(ev, { bubbles: true, composed: true }))
            );
        });

        const downloaded = await waitForPNG(outDir, 30000);
        if (!downloaded) {
            throw new Error(`PNG did not appear or was too small`);
        }

        const finalName = path.join(outDir, `${prefix}${variantID}.png`);

        // Verify file before rename
        const stats = fs.statSync(downloaded);
        if (stats.size < 1000) {
            fs.unlinkSync(downloaded); // Clean up bad file
            throw new Error(`PNG file too small (${stats.size} bytes)`);
        }

        fs.renameSync(downloaded, finalName);
    }

    // -----------------------------------------------------------------------
    //   FUNCTION: click cell to update IGV locus
    // -----------------------------------------------------------------------
    async function clickVariantRow(idx) {
        await ctx.page.evaluate((rowIndex) => {
            const row = document.querySelectorAll("#variant_table tr")[rowIndex];
            if (!row) return;
            const cell = row.querySelectorAll("td")[3];
            if (!cell) return;

            ["pointerdown", "mousedown", "mouseup", "pointerup", "click"].forEach(ev =>
                cell.dispatchEvent(new Event(ev, { bubbles: true, composed: true }))
            );
        }, idx);
    }

    async function processVariant(v) {
        // clear any stale download from a previous failed attempt
        try { fs.unlinkSync(path.join(outDir, "igvjs.png")); } catch (_) { /* none */ }

        await clickVariantRow(v.rowIndex);
        await sleep(500);   // wait for IGV rendering

        console.log("   Saving PNG…");
        await savePNG(v.id);
    }

    // Log browser-side state after a failure; the call itself may hang so bound it.
    async function logFailureState() {
        try {
            const m = await withTimeout(ctx.page.metrics(), 5000, "page.metrics");
            console.error(`   state: JSHeapUsed=${(m.JSHeapUsedSize / 2 ** 20).toFixed(0)}MB ` +
                          `Nodes=${m.Nodes} ${diag()}`);
        } catch (e) {
            console.error(`   state: page unresponsive (${e.message}) ${diag()}`);
        }
    }

    // -----------------------------------------------------------------------
    //   MAIN LOOP: per-variant retry, with backoff + fresh browser on failure
    // -----------------------------------------------------------------------
    const failed = [];

    for (const v of variants) {
        console.log(`→ Selecting variant: ${v.id}`);
        const t0 = Date.now();
        let ok = false;

        for (let attempt = 1; attempt <= MAX_ATTEMPTS && !ok; attempt++) {
            try {
                if (attempt > 1) {
                    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (attempt - 2))
                                  + Math.random() * 1000;
                    console.log(`   Backing off ${(delay / 1000).toFixed(1)}s, relaunching browser ` +
                                `(attempt ${attempt}/${MAX_ATTEMPTS})`);
                    await closeBrowser(ctx && ctx.browser);
                    await sleep(delay);
                    ctx = await openPage();
                }
                await processVariant(v);
                ok = true;
            } catch (err) {
                console.error(`   ✖ ${v.id} attempt ${attempt}/${MAX_ATTEMPTS} failed: ${err.message}`);
                await logFailureState();
            }
        }

        const secs = ((Date.now() - t0) / 1000).toFixed(1);
        if (ok) {
            console.log(`   ✔ Saved ${prefix}${v.id}.png (${secs}s, ${diag()})`);
        } else {
            console.error(`   ✖ Giving up on ${v.id} after ${MAX_ATTEMPTS} attempts (${secs}s)`);
            failed.push(v.id);
        }
    }

    await closeBrowser(ctx && ctx.browser);

    if (failed.length > 0) {
        console.error(`FAILED ${failed.length}/${variants.length} variants: ${failed.join(", ")}`);
        process.exit(1);
    }

    console.log("All variants processed.");
})();
