import { DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import {
  type CleanupOutcome,
  type ResourceUnreattachableReason,
  isConfirmedCleanup,
} from '@agent-device/contracts/durable-resource';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type {
  ScreenRecordingRuntimeOperations,
  ScreenRecordingStartInput,
} from '@agent-device/contracts/screen-recording-runtime';
import { provesAndroidScreenRecordTermination } from '@agent-device/contracts/screen-recording-runtime-host';
import { createScreenRecordingLiveHandle } from '@agent-device/capture-kit';
import {
  androidScreenRecordingDescriptorCodec,
  decodeNativeManifest,
  nativeManifestMatchesDescriptor,
  nativeManifestMatchesEnvelope,
  type AndroidRecordingDescriptor,
  type NativeManifest,
} from './manifest.ts';
import { cleanupVerifiedAndroidEvidence } from './cleanup.ts';
import { chunkHoldsNoVideo, nativeChunksDisposition } from './chunks.ts';
import type { NativePathDisposition } from '@agent-device/contracts/recording-native-path';
import { snapshot } from './live-snapshot.ts';
import { finalizeAndroidRecording } from './finalize.ts';
import {
  journalsVideo,
  proveRecorderEndedByBoot,
  provesNoVideoLeft,
  type BootProof,
} from './boot-proof.ts';

type Transport = Awaited<ReturnType<PlatformRuntimeHost['screenRecording']['android']['resolve']>>;
type Envelope = Parameters<
  ScreenRecordingRuntimeOperations['screenRecordingCleanup']
>[0]['envelope'];

type DescriptorEvidenceParams = {
  transport: Transport;
  device: Parameters<typeof nativeManifestMatchesEnvelope>[1];
  envelope: Envelope;
  descriptor: AndroidRecordingDescriptor;
  signal?: AbortSignal;
};

/** Whether a marker names the recording this record describes: one evidence-match rule. */
function markerMatchesRecord(marker: NativeManifest, params: DescriptorEvidenceParams): boolean {
  return (
    nativeManifestMatchesEnvelope(marker, params.device, params.envelope) &&
    nativeManifestMatchesDescriptor(marker, params.descriptor)
  );
}

/** The boot proof for the recording a durable record describes (ADR 0040). */
async function proveRecordEndedByBoot(params: DescriptorEvidenceParams): Promise<BootProof> {
  return await proveRecorderEndedByBoot({
    transport: params.transport,
    manifestPath: params.descriptor.manifestPath,
    recorderBootId: params.descriptor.recorderBootId,
    owns: (marker) => markerMatchesRecord(marker, params),
    signal: params.signal,
  });
}

async function readMatchingEvidence(
  params: DescriptorEvidenceParams,
): Promise<
  | Readonly<{ status: 'matched'; evidence: NativeManifest }>
  | Readonly<{ status: 'transport-unavailable' }>
  | Readonly<{ status: 'unmatched' }>
> {
  const { transport, descriptor, signal } = params;
  signal?.throwIfAborted();
  if (descriptor.transportMode !== transport.mode) return { status: 'transport-unavailable' };
  const nativeRead = await transport.readManifest(descriptor.manifestPath, signal);
  signal?.throwIfAborted();
  if (nativeRead.status === 'unavailable') return { status: 'transport-unavailable' };
  const evidence =
    nativeRead.status === 'read' ? decodeNativeManifest(nativeRead.contents) : undefined;
  return evidence && markerMatchesRecord(evidence, params)
    ? { status: 'matched', evidence }
    : { status: 'unmatched' };
}

export async function readLiveEvidence(params: {
  transport: Transport;
  deviceId: string;
  sessionId: string;
  fence: ScreenRecordingStartInput['fence'];
  manifestPath: string;
}): Promise<NativeManifest | undefined> {
  const nativeRead = await params.transport.readManifest(params.manifestPath);
  if (nativeRead.status !== 'read') return undefined;
  const evidence = decodeNativeManifest(nativeRead.contents);
  return evidence && liveEvidenceMatches(evidence, params) ? evidence : undefined;
}

function liveEvidenceMatches(
  evidence: NativeManifest,
  expected: Omit<Parameters<typeof readLiveEvidence>[0], 'transport' | 'manifestPath'>,
): boolean {
  return (
    evidence.deviceId === expected.deviceId &&
    evidence.sessionId === expected.sessionId &&
    evidence.fenceToken === expected.fence.token &&
    evidence.fenceGeneration === expected.fence.generation
  );
}

export async function reattachAndroidRecording(params: {
  host: PlatformRuntimeHost;
  transport: Transport;
  device: Parameters<typeof nativeManifestMatchesEnvelope>[1];
  input: Parameters<ScreenRecordingRuntimeOperations['screenRecordingReattach']>[0];
  signal?: AbortSignal;
}) {
  const { host, transport, device, input } = params;
  const parsed = androidScreenRecordingDescriptorCodec.decode(input.envelope.descriptor.body);
  if (parsed.status !== 'decoded')
    return unreattachable(DURABLE_RESOURCE_REASONS.descriptorInvalid.reason);
  const evidenceParams = {
    transport,
    device,
    envelope: input.envelope,
    descriptor: parsed.descriptor,
    signal: params.signal,
  };
  const first = await readMatchingEvidence(evidenceParams);
  if (first.status === 'transport-unavailable')
    return unreattachable(DURABLE_RESOURCE_REASONS.transportNotReattachable.reason);
  // Without a matching marker, only a later boot says what became of the recording. A marker that
  // reads only once that boot unlocked its storage is this recording's evidence after all.
  const proof =
    first.status === 'matched' ? undefined : await proveRecordEndedByBoot(evidenceParams);
  const evidence = first.status === 'matched' ? first.evidence : proof?.evidence;
  // With no evidence of this recording left on a later boot, the recorder is gone; the record names
  // that cause only when it journals no video, which a stop must still serve.
  if (!evidence)
    return proof?.ended && !journalsVideo(input.envelope.metadata)
      ? ({ status: 'missing', cause: 'boot-ended' } as const)
      : unreattachable(DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason);
  return await reattachEvidence({
    host,
    transport,
    device,
    input,
    descriptor: parsed.descriptor,
    evidence,
  });
}

export async function cleanupAndroidRecording(params: {
  transport: Transport;
  device: Parameters<typeof nativeManifestMatchesEnvelope>[1];
  input: Parameters<ScreenRecordingRuntimeOperations['screenRecordingCleanup']>[0];
  /** Cancels the read-only proof. A verified stop-and-delete that has begun is not canceled. */
  signal?: AbortSignal;
}): Promise<CleanupOutcome> {
  const parsed = androidScreenRecordingDescriptorCodec.decode(
    params.input.envelope.descriptor.body,
  );
  if (parsed.status !== 'decoded')
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason,
    };
  const evidenceParams = {
    transport: params.transport,
    device: params.device,
    envelope: params.input.envelope,
    descriptor: parsed.descriptor,
    signal: params.signal,
  };
  const first = await readMatchingEvidence(evidenceParams);
  if (first.status === 'transport-unavailable')
    return { status: 'cleanup-pending', reason: DURABLE_RESOURCE_REASONS.ownerUnavailable.reason };
  // A plain reboot keeps the marker, so a later boot is asked about even when it still matches. The
  // cleanup itself is the ordinary exact-owner one; the boot only decides whether the record may also
  // say why the recording ended, and that takes the shared discard rule.
  const proof = await proveRecordEndedByBoot(evidenceParams);
  const learned = params.input.envelope.metadata;
  if (proof.ended && !proof.evidence)
    return journalsVideo(learned)
      ? { status: 'already-missing' }
      : { status: 'already-missing', cause: 'boot-ended' };
  const evidence = proof.evidence ?? (first.status === 'matched' ? first.evidence : undefined);
  if (!evidence)
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
    };
  const endedWithoutVideo =
    proof.ended &&
    provesNoVideoLeft({
      learned,
      manifest: evidence,
      lostRemotePath: await lostOnlyChunk(params.transport, evidence, params.signal),
    });
  params.signal?.throwIfAborted();
  const cleanup = await cleanupVerifiedAndroidEvidence(
    params.transport,
    evidence,
    parsed.descriptor.manifestPath,
  );
  if (!endedWithoutVideo || !isConfirmedCleanup(cleanup)) return cleanup;
  return cleanup.status === 'cleaned'
    ? { status: 'cleaned', cause: 'boot-ended' }
    : { status: 'already-missing', cause: 'boot-ended' };
}

/** The path of a marker's only chunk when the device proves it holds no video. */
async function lostOnlyChunk(
  transport: Transport,
  evidence: NativeManifest,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const [only, ...rest] = evidence.chunks;
  if (!only || rest.length > 0 || evidence.pendingRemotePath !== undefined) return undefined;
  const lost = await chunkHoldsNoVideo(transport, only, signal);
  signal?.throwIfAborted();
  return lost ? only.remotePath : undefined;
}

async function reattachEvidence(params: {
  host: PlatformRuntimeHost;
  transport: Transport;
  device: Parameters<typeof nativeManifestMatchesEnvelope>[1];
  input: Parameters<ScreenRecordingRuntimeOperations['screenRecordingReattach']>[0];
  descriptor: AndroidRecordingDescriptor;
  evidence: NativeManifest;
}) {
  const { host, transport, device, input, descriptor, evidence } = params;
  if (evidence.completion !== undefined) {
    const observed = await observeCompletedEvidence(transport, evidence);
    if (observed.status === 'terminal')
      return {
        status: 'completed' as const,
        // The marker froze its disposition when the chunks were still owed a removal, so the replay
        // answers that field from the device in front of it (ADR 0024 2.3). A recording whose chunks
        // were disposed of while the daemon was down is not still owed a retirement.
        result: {
          ...evidence.completion,
          nativePathDisposition: observed.nativePathDisposition,
        },
      };
    return unreattachable(
      DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
      'Android recording completed evidence still names a live or unverifiable recorder.',
    );
  }
  if (evidence.pendingRemotePath !== undefined)
    return unreattachable(
      DURABLE_RESOURCE_REASONS.transportNotReattachable.reason,
      'Android recording launch was interrupted before its process identity was committed.',
    );
  const active = evidence.chunks.at(-1);
  if (!active) return { status: 'missing' as const };
  const running = await transport.inspect({
    pid: active.remotePid,
    remotePath: active.remotePath,
    startTime: active.remoteStartTime,
  });
  // A recorder that is not running is only finished with once the device has *answered* that its
  // artifact is gone: a probe that could not run leaves the recording finishable, so the caller can
  // pull it when the device answers again instead of being told a loss nobody observed (ADR 0024).
  // A stop that journaled a collected set or an export resumes from it, whatever the device kept.
  if (
    running !== 'owned-alive' &&
    !journalsVideo(input.envelope.metadata) &&
    (await transport.exists(active.remotePath)) === false
  )
    return unreattachable(
      DURABLE_RESOURCE_REASONS.transportNotReattachable.reason,
      'Android recording process ended before its artifact could be recovered.',
    );
  const inputForHandle = inputFromDescriptor(
    input.envelope.sessionId,
    input.envelope.fence,
    descriptor,
  );
  let nativeCleanupConfirmed = false;
  const handle = createScreenRecordingLiveHandle(snapshot(inputForHandle, evidence.startedAt), {
    finish: async (current, progress, signal) => {
      const outcome = await finalizeAndroidRecording({
        host,
        transport,
        evidence,
        manifestPath: descriptor.manifestPath,
        recording: current,
        startedAtMs: evidence.startedAt,
        reachedLimit: provesAndroidScreenRecordTermination(running),
        progress,
        recorderBootId: descriptor.recorderBootId,
        signal,
      });
      nativeCleanupConfirmed = true;
      return outcome;
    },
    forceCleanup: async (_current, signal) =>
      nativeCleanupConfirmed
        ? ({ status: 'cleaned' } as const)
        : await cleanupAndroidRecording({ transport, device, input, signal }),
  });
  return { status: 'active' as const, handle };
}

type CompletedEvidenceObservation =
  | Readonly<{ status: 'terminal'; nativePathDisposition: NativePathDisposition }>
  | Readonly<{ status: 'retained' }>;

async function observeCompletedEvidence(
  transport: Transport,
  evidence: NativeManifest,
): Promise<CompletedEvidenceObservation> {
  try {
    for (const chunk of evidence.chunks) {
      if (
        !provesAndroidScreenRecordTermination(
          await transport.inspect({
            pid: chunk.remotePid,
            remotePath: chunk.remotePath,
            startTime: chunk.remoteStartTime,
          }),
        )
      )
        return { status: 'retained' };
    }
    return {
      status: 'terminal',
      nativePathDisposition: await nativeChunksDisposition(transport, evidence.chunks),
    };
  } catch {
    return { status: 'retained' };
  }
}

function inputFromDescriptor(
  sessionId: string,
  fence: ScreenRecordingStartInput['fence'],
  descriptor: AndroidRecordingDescriptor,
): ScreenRecordingStartInput {
  return {
    sessionId,
    outputPath: descriptor.outputPath,
    ...(descriptor.clientOutputPath === undefined
      ? {}
      : { clientOutputPath: descriptor.clientOutputPath }),
    scope: descriptor.scope,
    showTouches: descriptor.showTouches,
    hideTouchesRequested: false,
    recordOnlySession: descriptor.recordOnlySession,
    ...(descriptor.activeSessionApp === undefined
      ? {}
      : { activeSessionApp: descriptor.activeSessionApp }),
    ...(descriptor.exportQuality === undefined ? {} : { exportQuality: descriptor.exportQuality }),
    ...(descriptor.fps === undefined ? {} : { fps: descriptor.fps }),
    fence,
  };
}

function unreattachable(reason: ResourceUnreattachableReason, message?: string) {
  return {
    status: 'unreattachable' as const,
    reason,
    ...(message === undefined ? {} : { message }),
  };
}
