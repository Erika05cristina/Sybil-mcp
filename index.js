require('dotenv').config();
const https = require('https');
const fs = require('fs');
const path = require('path');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');

const LOCK_FILE = path.join(__dirname, '.sybil-lock');
try {
    if (fs.existsSync(LOCK_FILE)) {
        const oldPid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8').trim(), 10);
        let processAlive = false;
        try { process.kill(oldPid, 0); processAlive = true; } catch (_) {}
        if (processAlive) {
            console.error(`⛔ Ya hay una instancia corriendo (PID ${oldPid}). Cerrando esta.`);
            process.exit(0);
        }
    }
    fs.writeFileSync(LOCK_FILE, String(process.pid));
    const cleanup = () => { try { fs.unlinkSync(LOCK_FILE); } catch (_) {} };
    process.on('exit', cleanup);
    process.on('SIGINT', () => { cleanup(); process.exit(0); });
    process.on('SIGTERM', () => { cleanup(); process.exit(0); });
} catch (lockErr) {
    console.error('⚠️ No se pudo gestionar el lock file:', lockErr.message);
}
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const ALERTS_FILE = path.join(__dirname, '.sybil-alerts.json');
let isProcessing = false;

let alertedInThisSession = new Set();
try {
    const raw = fs.readFileSync(ALERTS_FILE, 'utf8');
    alertedInThisSession = new Set(JSON.parse(raw));
    console.error(`📂 Historial cargado: ${alertedInThisSession.size} alertas conocidas.`);
} catch (e) {
    console.error('📂 Sin historial previo, iniciando registro nuevo.');
}

function saveAlerts() {
    try {
        fs.writeFileSync(ALERTS_FILE, JSON.stringify([...alertedInThisSession]));
    } catch (e) {
        console.error('⚠️ No se pudo guardar historial en disco:', e.message);
    }
}

function callNotion(notionPath, body) {
    return new Promise((resolve, reject) => {
        const options = {
            hostname: 'api.notion.com',
            path: `/v1/${notionPath}`,
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${process.env.NOTION_TOKEN}`,
                'Notion-Version': '2022-06-28',
                'Content-Type': 'application/json'
            }
        };
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try { resolve(JSON.parse(data)); }
                catch (e) { resolve({ error: 'Parse error' }); }
            });
        });
        req.on('error', (e) => reject(e));
        req.write(JSON.stringify(body || {}));
        req.end();
    });
}

async function runSybilIntelligence() {
    if (isProcessing) return '⏳ Ya hay un ciclo en proceso, intenta en unos segundos.';
    isProcessing = true;
    const foundAlerts = [];      // Newly created alerts this cycle
    const allActiveRisks = [];   // ALL currently active risks (new + already known)

    try {
        const engId = process.env.ID_ENGINEERING.trim();
        const mktId = process.env.ID_MARKETING.trim();
        const alertId = process.env.ID_ALERTAS.trim();

        const [engData, mktData] = await Promise.all([
            callNotion(`databases/${engId}/query`),
            callNotion(`databases/${mktId}/query`)
        ]);

        for (const task of engData.results) {
            const status = task.properties.Status?.select?.name || task.properties.Status?.status?.name;
            const taskName = task.properties.Task?.title[0]?.plain_text || 'Task';

            if (status !== 'Delayed') {
                let changed = false;
                alertedInThisSession.forEach(val => {
                    if (val.includes(taskName)) { alertedInThisSession.delete(val); changed = true; }
                });
                if (changed) saveAlerts();
                continue;
            }

            const dueDate = new Date(task.properties['Due Date']?.date?.start);

            for (const camp of mktData.results) {
                const launchDate = new Date(camp.properties['Launch Date']?.date?.start);
                const campName = camp.properties.Campaign?.title[0]?.plain_text || 'Campaign';
                const budget = camp.properties['Daily Budget']?.number || 0;

                const alertUniqueName = `Risk: ${campName}`;

                if (launchDate <= dueDate) {
                    const riskInfo = { name: alertUniqueName, task: taskName, budget };
                    allActiveRisks.push(riskInfo); // Always track as an active risk

                    // Skip CREATING a new alert if already known
                    if (alertedInThisSession.has(alertUniqueName)) {
                        console.error(`⏭️ Already known (disk): ${alertUniqueName}`);
                        continue;
                    }

                    let alreadyInNotion = false;
                    try {
                        const existsInNotion = await callNotion(`databases/${alertId}/query`, {
                            filter: { property: 'Alert', title: { equals: alertUniqueName } }
                        });
                        if (existsInNotion.results && existsInNotion.results.length > 0) {
                            alreadyInNotion = true;
                        }
                    } catch (filterErr) {
                        console.error('⚠️ Filter query failed, using disk only:', filterErr.message);
                    }

                    if (alreadyInNotion) {
                        alertedInThisSession.add(alertUniqueName);
                        saveAlerts();
                        console.error(`⏭️ Already in Notion: ${alertUniqueName}`);
                        continue;
                    }

                    // New risk — create alert in Notion
                    alertedInThisSession.add(alertUniqueName);
                    saveAlerts();
                    foundAlerts.push(riskInfo);

                    console.error(`🚨 New alert: ${alertUniqueName}`);

                    await callNotion('comments', {
                        parent: { page_id: task.id },
                        rich_text: [{ text: { content: `⚠️ SYBIL: Loss of $${budget} detected.` } }]
                    });
                    await callNotion('pages', {
                        parent: { database_id: alertId },
                        properties: {
                            'Alert': { title: [{ text: { content: alertUniqueName } }] },
                            'Origin': { rich_text: [{ text: { content: taskName } }] },
                            'Impact': { number: budget },
                            'DateDetection': { date: { start: new Date().toISOString() } }
                        }
                    });
                }
            }
        }
        isProcessing = false;

        // Build summary for Claude — report ALL active risks, not just new ones
        if (allActiveRisks.length === 0) {
            return '✅ No financial risks detected. All engineering tasks are on track — no delays colliding with active campaigns.';
        }

        const lines = allActiveRisks.map(a => {
            const isNew = foundAlerts.some(f => f.name === a.name);
            const tag = isNew ? '🆕 NEW' : '⚠️ ONGOING';
            return `${tag} | ${a.name} | At-risk task: "${a.task}" | Estimated impact: $${a.budget}/day`;
        });

        const newCount = foundAlerts.length;
        const ongoingCount = allActiveRisks.length - newCount;
        const summary = [];
        if (newCount > 0) summary.push(`${newCount} new alert(s) created in Notion`);
        if (ongoingCount > 0) summary.push(`${ongoingCount} ongoing risk(s) already on record`);

        return `⚠️ ${allActiveRisks.length} active financial risk(s) detected (${summary.join(', ')}):\n\n${lines.join('\n')}`;

    } catch (e) {
        isProcessing = false;
        console.error('Error:', e.message);
        return `❌ Error al analizar riesgos: ${e.message}`;
    }
}

const server = new Server(
    { name: 'notion-sybil-server', version: '1.0.0' },
    { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{
        name: 'check_sybil_risk',
        description: 'Checks Notion for financial risks',
        inputSchema: { type: 'object', properties: {} }
    }]
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name === 'check_sybil_risk') {
        const result = await runSybilIntelligence();
        return { content: [{ type: 'text', text: result }] };
    }
    throw new Error('Tool not found');
});

async function startAutoWatch() {
    await runSybilIntelligence();
    setInterval(async () => {
        await runSybilIntelligence();
    }, 10000);
}

async function runServer() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('📡 Sybil MCP Server is LIVE!');
    startAutoWatch();
}

runServer();