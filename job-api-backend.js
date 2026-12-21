const { randomUUID } = require('crypto');

// Route each request to one registered Control window, never every mirror.
function createJobApiRouter() {
    let runner = null;
    const pending = new Map();
    const reply = (client, requestId, payload) => {
        if (client.readyState === 1) client.send(JSON.stringify({ type: 'jobControlResult', requestId, ...payload }));
    };
    return {
        handle(data, client) {
            if (data.type === 'registerJobRunner') {
                if (!runner || runner.readyState !== 1) runner = client;
                return true;
            }
            if (data.type === 'jobControl') {
                if (!runner || runner.readyState !== 1) {
                    reply(client, data.requestId, { error: 'Open Ooznest Control and connect its backend first.' });
                    return true;
                }
                const id = randomUUID();
                const timer = setTimeout(() => {
                    pending.delete(id);
                    reply(client, data.requestId, { error: 'Control did not reply; outcome unknown. Do not retry movement automatically.' });
                }, 15000);
                pending.set(id, { client, requestId: data.requestId, timer });
                runner.send(JSON.stringify({ type: 'jobControl', requestId: id, action: data.action, arguments: data.arguments }));
                return true;
            }
            if (data.type === 'jobControlResult') {
                const request = pending.get(data.requestId);
                if (client !== runner || !request) return true;
                clearTimeout(request.timer);
                pending.delete(data.requestId);
                reply(request.client, request.requestId, data.error ? { error: data.error } : { result: data.result });
                return true;
            }
            return false;
        },
        disconnect(client) {
            if (runner === client) runner = null;
            for (const [id, request] of pending) {
                if (!runner || request.client === client) {
                    clearTimeout(request.timer);
                    pending.delete(id);
                    if (request.client !== client) reply(request.client, request.requestId, { error: 'Control disconnected; job outcome unknown.' });
                }
            }
        }
    };
}
module.exports = { createJobApiRouter };
