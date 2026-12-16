import Foundation
import Testing
@testable import Xum

@MainActor
struct DemoActivityTests {
    private func client(_ demo: DemoServer) -> APIClient {
        APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: demo.transport)
    }

    private func activities(_ client: APIClient) async throws -> [String: WorkspaceActivity] {
        try await client.call("workspace/activity/list").object?.mapValues(WorkspaceActivity.init(json:)) ?? [:]
    }

    @Test func workflowControlsUpdateTheListAndTheOpenRun() async throws {
        let demo = DemoServer(pace: .instant)
        let app = AppModel(servers: demoStore(live: noNetwork(), demo: demo))
        app.enterDemo()
        defer { app.exitDemo() }
        await demoWait { app.list?.activity.values.contains { !$0.activeWorkflowRunIds.isEmpty } == true }
        let list = try #require(app.list)
        let id = try #require(list.activity.first { !$0.value.activeWorkflowRunIds.isEmpty }?.key)
        let client = try #require(app.servers.currentClient)
        let store = WorkflowRunsStore(workspaceId: id, client: client)
        let follow = Task { await store.follow() }
        defer { follow.cancel() }
        await demoWait { store.loaded }
        let run = try #require(store.runs.first)
        #expect(list.activity[id]?.activeWorkflowRunIds == [run.id])
        let view = WorkflowRunView(run)
        #expect(view.phases.contains { $0.lifecycle == .completed && !$0.steps.isEmpty })
        #expect(view.phases.contains { $0.lifecycle == .running && !$0.steps.isEmpty })
        #expect(await store.perform(.interrupt, on: run))
        await demoWait { list.activity[id]?.activeWorkflowRunIds.isEmpty == true }
        #expect(list.activity[id]?.activeWorkflowRunIds.isEmpty == true)
        let interrupted = try #require(store.runs.first)
        #expect(interrupted.actions.contains(.resume))
        let reread = WorkflowRunsStore(workspaceId: id, client: client)
        let refresh = Task { await reread.follow() }
        defer { refresh.cancel() }
        await demoWait { reread.loaded }
        #expect(reread.runs.first?.status == .interrupted)
        #expect(await store.perform(.resume, on: interrupted))
        await demoWait { store.runs.first?.isLive == true && list.activity[id]?.activeWorkflowRunIds == [run.id] }
        #expect(store.runs.first?.isLive == true)
        #expect(list.activity[id]?.activeWorkflowRunIds == [run.id])
    }

    @Test func aForkDoesNotInheritLiveJobs() async throws {
        let client = client(DemoServer(pace: .instant))
        let active = try await activities(client).filter { $0.value.isLiveActive }
        #expect(!active.isEmpty)
        for id in active.keys {
            let fork = try await WorkspaceActions(client: client).fork(id)
            let refreshed = try await activities(client)
            #expect(refreshed[fork.id]?.isLiveActive == false)
            #expect(refreshed[id]?.isLiveActive == true)
        }
    }

    @Test func stoppingTheBuildMonitorClearsActivityUntilDemoReset() async throws {
        let demo = DemoServer(pace: .instant)
        let client = client(demo)
        let active = try await activities(client)
        let id = try #require(active.first { $0.value.activeBashMonitorCount > 0 }?.key)
        let line = ActivityLineStore(workspaceId: id, client: client)
        let follow = Task { await line.followBashes() }
        defer { follow.cancel() }
        await demoWait { !line.processes.isEmpty }
        let process = try #require(line.visibleProcesses.first)
        #expect(process.monitor?.stopped == false)
        #expect(active[id]?.activeBashMonitorCount == line.visibleProcesses.count)
        var output = BashOutputBuffer()
        output.apply(try await line.readOutput(process.id, after: output))
        let text = output.text
        #expect(!text.isEmpty)
        output.apply(try await line.readOutput(process.id, after: output))
        #expect(output.text == text)
        await line.terminate(process.id)
        await demoWait { line.visibleProcesses.isEmpty }
        #expect(line.visibleProcesses.isEmpty && line.lastError == nil)
        #expect(try await activities(client)[id]?.activeBashMonitorCount == 0)
        output.apply(try await line.readOutput(process.id, after: output))
        #expect(output.isDone)
        follow.cancel()
        await demo.reset()
        #expect(try await activities(client)[id]?.activeBashMonitorCount == 1)
    }
}
