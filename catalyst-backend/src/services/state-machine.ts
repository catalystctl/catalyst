/**
 * Server State Machine
 * Manages server lifecycle state transitions with validation
 */

import { ServerState } from "../shared-types.js";

export interface StateTransition {
  from: ServerState;
  to: ServerState;
  allowed: boolean;
  reason?: string;
}

export class ServerStateMachine {
  // Define allowed state transitions
  private static readonly TRANSITIONS: Map<ServerState, ServerState[]> = new Map([
    [
      ServerState.STOPPED,
      [ServerState.INSTALLING, ServerState.STARTING, ServerState.ERROR, ServerState.SUSPENDED, ServerState.ARCHIVED, ServerState.RESTORING, ServerState.CREATING_BACKUP, ServerState.TRANSFERRING, ServerState.CLONING],
    ],
    [ServerState.INSTALLING, [ServerState.STOPPED, ServerState.ERROR]],
    [
      ServerState.STARTING,
      [ServerState.RUNNING, ServerState.ERROR, ServerState.STOPPED, ServerState.SUSPENDED],
    ],
    [
      ServerState.RUNNING,
      // STARTING: agent-initiated auto-restart emits 'starting' while the DB
      // still reads RUNNING (the agent suppresses the intermediate 'crashed'
      // when the restart succeeds) — rejecting it made restarts invisible.
      [ServerState.STOPPING, ServerState.CRASHED, ServerState.ERROR, ServerState.SUSPENDED, ServerState.INSTALLING, ServerState.TRANSFERRING, ServerState.UNHEALTHY, ServerState.STARTING],
    ],
    [ServerState.STOPPING, [ServerState.STOPPED, ServerState.ERROR]],
    [ServerState.CRASHED, [ServerState.STARTING, ServerState.STOPPED, ServerState.INSTALLING]],
    // TCP-probe failure while running; recovers to RUNNING or ends in any
    // stop/crash path the agent reports next.
    [ServerState.UNHEALTHY, [ServerState.RUNNING, ServerState.STOPPED, ServerState.CRASHED, ServerState.STARTING, ServerState.STOPPING]],
    [ServerState.SUSPENDED, [ServerState.STOPPED, ServerState.STARTING, ServerState.ERROR]],
    [ServerState.ARCHIVED, [ServerState.STOPPED, ServerState.ERROR]],
    [ServerState.ERROR, [ServerState.STOPPED, ServerState.INSTALLING, ServerState.STARTING, ServerState.STOPPING]],
    // Transitional states for backup operations — always return to STOPPED on completion
    [ServerState.RESTORING, [ServerState.STOPPED, ServerState.ERROR]],
    [ServerState.CREATING_BACKUP, [ServerState.STOPPED, ServerState.ERROR]],
    // Node transfer / clone operations
    [ServerState.TRANSFERRING, [ServerState.STOPPED, ServerState.ERROR, ServerState.INSTALLING]],
    [ServerState.CLONING, [ServerState.STOPPED, ServerState.ERROR, ServerState.INSTALLING]],
  ]);

  /**
   * Validate if a state transition is allowed
   */
  static canTransition(from: ServerState, to: ServerState): boolean {
    const allowedStates = this.TRANSITIONS.get(from);
    return allowedStates ? allowedStates.includes(to) : false;
  }

  /**
   * Get all allowed next states for a given state
   */
  static getAllowedTransitions(from: ServerState): ServerState[] {
    return this.TRANSITIONS.get(from) || [];
  }

  /**
   * Validate and get transition details
   */
  static validateTransition(from: ServerState, to: ServerState): StateTransition {
    const allowed = this.canTransition(from, to);
    return {
      from,
      to,
      allowed,
      reason: allowed ? undefined : `Cannot transition from ${from} to ${to}`,
    };
  }

  /**
   * Check if server can be started
   */
  static canStart(currentState: ServerState): boolean {
    return [ServerState.STOPPED, ServerState.CRASHED, ServerState.SUSPENDED, ServerState.ERROR].includes(currentState);
  }

  /**
   * Check if server can be stopped
   */
  static canStop(currentState: ServerState): boolean {
    return [ServerState.RUNNING, ServerState.STARTING, ServerState.ERROR, ServerState.CRASHED].includes(currentState);
  }

  /**
   * Check if server can be restarted
   */
  static canRestart(currentState: ServerState): boolean {
    return [ServerState.RUNNING, ServerState.STOPPED, ServerState.ERROR, ServerState.CRASHED].includes(currentState);
  }

  /**
   * Check if server is in a terminal error state
   */
  static isErrorState(state: ServerState): boolean {
    return [ServerState.ERROR, ServerState.CRASHED].includes(state);
  }

  /**
   * Check if server is running or operational
   */
  static isRunning(state: ServerState): boolean {
    return state === ServerState.RUNNING;
  }

  /**
   * Check if server is transitioning
   */
  static isTransitioning(state: ServerState): boolean {
    return [ServerState.INSTALLING, ServerState.STARTING, ServerState.STOPPING, ServerState.RESTORING, ServerState.CREATING_BACKUP, ServerState.TRANSFERRING, ServerState.CLONING].includes(state);
  }
}
