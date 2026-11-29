import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { AnalysisResult, DocumentSnapshot } from "../../src/models/analysis";
import { DocumentService } from "../../src/services/documentService";
import type { SourceDocument } from "../../src/services/documentService";

function setup(context: TestContext) {
    const clock = context.mock.timers;
    clock.enable({ apis: ["Date", "setTimeout"] });
    context.mock.method(performance, "now", () => Date.now());
    let document: SourceDocument = {
        uri: "file:///First.cs", path: "/First.cs", version: 1, scheme: "file", languageId: "csharp", eol: "lf",
        getText: () => "class First {}",
    };
    const requests: { time: number; snapshot: DocumentSnapshot; complete: () => void }[] = [];
    const service = new DocumentService({
        analyze: snapshot => new Promise<AnalysisResult>(resolve => {
            requests.push({ time: performance.now(), snapshot, complete: () => resolve({
                uri: snapshot.uri, version: snapshot.version, status: "ok", roots: [], diagnostics: [],
            }) });
        }),
        discardQueuedAnalysis: () => undefined,
    }, () => document, () => undefined);
    context.after(() => service.dispose());
    service.setVisible(true);
    return {
        clock, requests, service,
        edit() {
            document = { ...document, version: document.version + 1 };
            service.documentChanged(document.uri);
        },
        switchDocument() {
            document = { ...document, uri: "file:///Second.cs", path: "/Second.cs", version: 1 };
            service.activeEditorChanged();
        },
        async complete(index: number) {
            const complete = requests[index]?.complete;
            assert.ok(complete);
            complete();
            await Promise.resolve();
        },
    };
}

for (const retype of [false, true]) {
    test(`R2/G3-A: wait for the ${retype ? "extended" : "first"} edit deadline before sending recovery`, async context => {
        const { clock, requests, service, edit, complete } = setup(context);
        service.recoverAfterTransportFailure();
        clock.tick(450);
        edit();
        clock.tick(50);
        assert.equal(requests.length, 1);
        if (retype) {
            clock.tick(100);
            edit();
            clock.tick(199);
        } else {
            clock.tick(149);
        }
        assert.equal(requests.length, 1);
        clock.tick(1);
        assert.equal(requests[1]?.time, retype ? 800 : 650);
        assert.equal(requests[1]?.snapshot.version, retype ? 3 : 2);
        await complete(1);
        assert.equal(service.state.kind, "result");
        clock.tick(500);
        assert.equal(requests.length, 2);
    });
}

for (const switchTime of [499, 550]) {
    test(`R2/G3-A: switching at ${switchTime} ms drops the old edit deadline but keeps the transport delay`, context => {
        const { clock, requests, service, edit, switchDocument } = setup(context);
        service.recoverAfterTransportFailure();
        clock.tick(450);
        edit();
        clock.tick(switchTime - 450);
        assert.equal(requests.length, 1);
        switchDocument();
        if (switchTime < 500) {
            assert.equal(requests.length, 1);
            clock.tick(1);
        }
        assert.equal(requests[1]?.time, Math.max(switchTime, 500));
        assert.equal(requests[1]?.snapshot.uri, "file:///Second.cs");
        clock.tick(200);
        assert.equal(requests.length, 2);
    });
}

test("R2/G3-A: hiding cancels a deferred recovery before it is sent", context => {
    const { clock, requests, service, edit } = setup(context);
    service.recoverAfterTransportFailure();
    clock.tick(450);
    edit();
    clock.tick(100);
    service.setVisible(false);
    clock.tick(100);
    assert.equal(requests.length, 1);
    assert.equal(service.state.kind, "hidden");
});

for (const retype of [false, true]) {
    test(`R2/G3-A: discard the stale recovery and honor the ${retype ? "latest" : "original"} edit deadline`, async context => {
        const { clock, requests, service, edit, complete } = setup(context);
        service.recoverAfterTransportFailure();
        clock.tick(499);
        assert.equal(requests.length, 1);
        clock.tick(1);
        assert.equal(requests[1]?.time, 500);
        clock.tick(25);
        edit();
        if (retype) {
            clock.tick(90);
            edit();
        }
        clock.tick(10);
        await complete(1);
        assert.equal(service.state.kind, "loading");
        assert.equal(requests.length, 2);

        clock.tick(189);
        assert.equal(requests.length, 2);
        clock.tick(1);
        assert.equal(requests[2]?.time, retype ? 815 : 725);
        assert.equal(requests[2]?.snapshot.version, retype ? 3 : 2);
        await complete(2);
        assert.equal(service.state.kind, "result");
    });
}

test("R2/G3-A: switching editors clears the previous edit deadline and hiding suppresses requests", async context => {
    const { clock, requests, service, edit, switchDocument, complete } = setup(context);
    service.recoverAfterTransportFailure();
    clock.tick(500);
    edit();
    switchDocument();
    await complete(1);
    assert.equal(requests[2]?.time, 500);
    assert.equal(requests[2]?.snapshot.uri, "file:///Second.cs");
    edit();
    service.setVisible(false);
    clock.tick(200);
    assert.equal(requests.length, 3);
    assert.equal(service.state.kind, "hidden");
    service.setVisible(true);
    assert.equal(requests[3]?.snapshot.version, 2);
});
