import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
  type OrchestrationV2PlanArtifact,
  type ServerProvider,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const makeLayer = (
  instances: Layer.Layer<ProviderInstanceRegistry.ProviderInstanceRegistry> = ProviderInstanceRegistry.layerEmpty,
) => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        instances,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
};

const layer = makeLayer();

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("stamps a Pi usage limit from the billed driver's windows", () =>
    Effect.gen(function* () {
      type SessionWindow = {
        id: string;
        kind: "session";
        label: string;
        usedPercent: number;
        resetsAt: string;
      };
      const windows = yield* Ref.make<ReadonlyArray<SessionWindow>>([]);
      const nextWindows = yield* Ref.make<ReadonlyArray<SessionWindow>>([]);
      let refreshes = 0;
      const codex = {
        instanceId: ProviderInstanceId.make("codex"),
        driverKind: ProviderDriverKind.make("codex"),
        snapshot: {
          getSnapshot: Ref.get(windows).pipe(
            Effect.map(
              (current) =>
                ({
                  usageLimits: { checkedAt: "1970-01-01T00:00:00.000Z", windows: current },
                }) as ServerProvider,
            ),
          ),
          refreshUsage: () =>
            Ref.get(nextWindows).pipe(
              Effect.flatMap((next) => Ref.set(windows, next)),
              Effect.tap(() =>
                Effect.sync(() => {
                  refreshes += 1;
                }),
              ),
            ),
        },
      } as unknown as ProviderInstance;
      const changes = yield* PubSub.unbounded<void>();
      const instances = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: () => Effect.undefined,
        listInstances: Effect.succeed([codex]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: PubSub.subscribe(changes),
      });
      yield* Effect.gen(function* () {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const stale = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 30 * 60_000));
        const future = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 2 * 60 * 60_000));
        const session = (resetsAt: string, usedPercent: number) => [
          {
            id: "primary",
            kind: "session" as const,
            label: "Session",
            usedPercent,
            resetsAt,
          },
        ];
        yield* Ref.set(windows, session(stale, 40));
        yield* Ref.set(nextWindows, session(future, 100));
        const eventSink = yield* EventSink.EventSinkV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        yield* createThread;
        const runId = RunId.make("run:pi-limit");
        const pi = ProviderDriverKind.make("pi");
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              occurredAt: now,
              payload: {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId: ProviderInstanceId.make("pi_matt"),
                modelSelection: {
                  instanceId: ProviderInstanceId.make("pi_matt"),
                  model: "openai-codex/gpt-6.2-sol",
                },
                providerThreadId: null,
                userMessageId: MessageId.make("message:pi-limit"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "running",
                requestedAt: now,
                startedAt: now,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
        const stored = yield* ingestor.ingestNormalized({
          providerSessionId: yield* idAllocator.allocate.providerSession({
            providerInstanceId: ProviderInstanceId.make("pi_matt"),
            threadId,
          }),
          providerInstanceId: ProviderInstanceId.make("pi_matt"),
          threadId,
          runId,
          event: {
            type: "turn.terminal",
            driver: pi,
            providerThreadId: idAllocator.derive.providerThread({
              driver: pi,
              nativeThreadId: "pi-limited",
            }),
            providerTurnId: idAllocator.derive.providerTurn({
              driver: pi,
              nativeTurnId: "pi-limited-turn",
            }),
            runOrdinal: 1,
            failureItemOrdinal: 1,
            status: "failed",
            failure: makeProviderFailure({
              class: "usage_limit",
              message: "Codex error: The usage limit has been reached",
            }),
            threadDisposition: "reusable",
          },
        });
        const item = stored.find((storedEvent) => storedEvent.event.type === "turn-item.updated");
        if (item?.event.type !== "turn-item.updated" || item.event.payload.type !== "error") {
          return yield* Effect.die("missing error item");
        }
        assert.equal(item.event.payload.failure.resetAt, future);
        assert.equal(refreshes, 1);
      }).pipe(Effect.provide(makeLayer(instances)));
    }),
  );
});
