// Summary revisions and output cursors belong to different streams.
function createRunFeed(load, handlers) {
  let socket,
    selection,
    epoch,
    baseline = 0,
    generation = 0,
    buffering = false;
  let queued = [],
    runs = new Map(),
    workflowRevisions = new Map(),
    runRevisions = new Map();
  let snapshotSerial = 0;
  let detailRevision = 0;
  const accept = (revisions, key, revision) => {
    if (revision <= (revisions.get(key) ?? baseline)) return false;
    revisions.set(key, revision);
    return true;
  };
  function apply(frame) {
    const { workflow, run, revision } = frame;
    if (accept(workflowRevisions, workflow.id, revision))
      handlers.activity(workflow);
    if (
      run &&
      run.workflowId === selection.scope.workflowId &&
      accept(runRevisions, run.id, revision)
    ) {
      const earlier = runs.get(run.id);
      runs.set(run.id, { ...earlier, ...run });
      handlers.summary(run);
    }
  }
  function subscribe(next) {
    if (!socket || socket.readyState !== 1 || selection?.key === next.key)
      return;
    selection = next;
    generation++;
    buffering = true;
    detailRevision = 0;
    queued = [];
    socket.send(
      JSON.stringify({ type: 'subscribe', generation, ...next.scope }),
    );
  }
  async function snapshot(frame) {
    const serial = ++snapshotSerial;
    const scope = selection.scope;
    const current = () =>
      serial === snapshotSerial && frame.generation === generation && socket;
    try {
      const data = await load(scope.workflowId);
      if (!current()) return;
      if (data.epoch !== frame.epoch) {
        // The HTTP server was restarted independently of this socket.
        socket.close();
        return;
      }
      epoch = data.epoch;
      baseline = data.revision;
      workflowRevisions = new Map();
      runRevisions = new Map();
      runs = new Map(data.runs.map((run) => [run.id, run]));
      for (const workflow of data.workflows) handlers.activity(workflow);
      const buffered = queued;
      queued = [];
      buffering = false;
      for (const update of buffered.sort(
        (first, second) => first.revision - second.revision,
      )) {
        if (update.epoch === epoch) apply(update);
      }
      handlers.snapshot(
        [...runs.values()].sort((first, second) =>
          String(second.started_at ?? '').localeCompare(
            String(first.started_at ?? ''),
          ),
        ),
        scope,
      );
    } catch (error) {
      if (!current()) return;
      handlers.error(error);
      socket.close();
    }
  }
  function receive(frame) {
    if (!selection) return false;
    if (frame.type === 'subscribed') {
      if (frame.generation === generation) void snapshot(frame);
      return true;
    }
    if (frame.type === 'runSummary') {
      if (frame.generation !== generation) return true;
      if (buffering) {
        if (queued.length >= 256) socket.close();
        else queued.push(frame);
      } else if (frame.epoch === epoch) apply(frame);
      return true;
    }
    if (frame.type === 'runInvalidated') {
      if (
        !buffering &&
        frame.generation === generation &&
        frame.epoch === epoch &&
        frame.revision > Math.max(detailRevision, baseline) &&
        frame.workflowId === selection.scope.workflowId &&
        frame.runId === selection.scope.runId
      ) {
        detailRevision = frame.revision;
        handlers.invalidate(frame.runId, frame.workflowId);
      }
      return true;
    }
    return false;
  }
  return {
    open(connection) {
      socket = connection;
      selection = undefined;
    },
    close(connection) {
      if (connection !== socket) return;
      socket = undefined;
      selection = undefined;
      snapshotSerial++;
    },
    subscribe,
    receive,
  };
}
