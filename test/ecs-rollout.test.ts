import assert from 'node:assert/strict';
import test from 'node:test';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import * as Sinon from 'sinon';
import Actions from '../lib/actions.js';
import ECSRollout from '../lib/ecs-rollout.js';
import {
    CloudFormationClient,
    DescribeStacksCommand,
    DescribeStackEventsCommand
} from '@aws-sdk/client-cloudformation';
import type { StackEvent } from '@aws-sdk/client-cloudformation';
import {
    ECSClient,
    DescribeServicesCommand,
    DescribeTaskDefinitionCommand,
    DescribeTasksCommand,
    ListTasksCommand
} from '@aws-sdk/client-ecs';
import type { Deployment, ServiceEvent, Task } from '@aws-sdk/client-ecs';

const ARN = 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service';
const TASK = 'arn:aws:ecs:us-east-1:123456789012:task/my-cluster/';
const STARTED = new Date('2026-01-01T00:00:00Z');

const client = {
    region: 'us-east-1',
    credentials: {
        accessKeyId: '123',
        secretAccessKey: '321'
    }
};

interface State {
    deployments: Deployment[];
    events: ServiceEvent[];
    running: Task[];
    stopped: Task[];
    healthCheck: boolean;
    calls: number;
    error?: Error;
}

function state(): State {
    return { deployments: [], events: [], running: [], stopped: [], healthCheck: true, calls: 0 };
}

function deployments(running: number, pending: number, failed: number, old: number, extra: Deployment = {}): Deployment[] {
    return [{
        id: 'ecs-svc/new',
        status: 'PRIMARY',
        taskDefinition: 'arn:aws:ecs:us-east-1:123456789012:task-definition/api:2',
        desiredCount: 2,
        runningCount: running,
        pendingCount: pending,
        failedTasks: failed,
        rolloutState: 'IN_PROGRESS',
        ...extra
    }, {
        id: 'ecs-svc/old',
        status: 'ACTIVE',
        desiredCount: 2,
        runningCount: old,
        pendingCount: 0,
        failedTasks: 0
    }];
}

function stubECS(current: State) {
    return Sinon.stub(ECSClient.prototype, 'send').callsFake((command) => {
        current.calls++;
        if (current.error) return Promise.reject(current.error);

        if (command instanceof DescribeServicesCommand) {
            return Promise.resolve({
                services: [{ serviceArn: ARN, deployments: current.deployments, events: current.events }]
            });
        } else if (command instanceof ListTasksCommand) {
            const tasks = command.input.desiredStatus === 'STOPPED' ? current.stopped : current.running;
            const arns = command.input.startedBy === 'ecs-svc/new' ? tasks.map((task) => task.taskArn) : [];
            const offset = Number(command.input.nextToken ?? 0);
            return Promise.resolve({
                taskArns: arns.slice(offset, offset + 100),
                nextToken: offset + 100 < arns.length ? String(offset + 100) : undefined
            });
        } else if (command instanceof DescribeTasksCommand) {
            const tasks = [...current.running, ...current.stopped];
            if ((command.input.tasks ?? []).length > 100) return Promise.reject(new Error('Too many tasks'));
            return Promise.resolve({
                tasks: tasks.filter((task) => (command.input.tasks ?? []).includes(String(task.taskArn)))
            });
        } else if (command instanceof DescribeTaskDefinitionCommand) {
            return Promise.resolve({
                taskDefinition: {
                    containerDefinitions: [{
                        name: 'api',
                        ...(current.healthCheck ? { healthCheck: { command: ['CMD', 'true'] } } : {})
                    }]
                }
            });
        }

        return Promise.reject(new Error('Unexpected command'));
    });
}

function serviceEvent(status: string, extra: Partial<StackEvent> = {}): StackEvent {
    return {
        StackId: 'Stack-123',
        StackName: 'my-stack',
        EventId: status,
        LogicalResourceId: 'Service',
        PhysicalResourceId: ARN,
        ResourceType: 'AWS::ECS::Service',
        ResourceStatus: status as StackEvent['ResourceStatus'],
        Timestamp: STARTED,
        ...extra
    };
}

function collect() {
    const lines: string[] = [];
    const rollout = new ECSRollout({
        ...client,
        pollInterval: 5,
        write: (msg: string) => { lines.push(stripVTControlCharacters(msg)); }
    });
    return { lines, rollout };
}

async function until(fn: () => boolean) {
    for (let i = 0; i < 400; i++) {
        if (fn()) return;
        await sleep(5);
    }
    throw new Error('Timed out waiting for condition');
}

async function polls(current: State, count = 3) {
    const target = current.calls + count * 6;
    await until(() => current.calls >= target);
}

test('[ecs-rollout] healthy rollout', async () => {
    const current = state();
    current.deployments = deployments(0, 2, 0, 2);
    current.events = [{
        id: 'before',
        createdAt: new Date(STARTED.getTime() - 60000),
        message: '(service my-service) has reached a steady state.'
    }];
    stubECS(current);

    const { lines, rollout } = collect();

    try {
        await rollout.handle(serviceEvent('UPDATE_IN_PROGRESS'));
        await until(() => lines.length === 1);

        current.running = [
            { taskArn: TASK + 'aaaaaaaa1111', healthStatus: 'UNKNOWN' },
            { taskArn: TASK + 'bbbbbbbb2222', healthStatus: 'UNKNOWN' }
        ];
        current.events = [{
            id: 'started',
            createdAt: new Date(STARTED.getTime() + 1000),
            message: '(service my-service) has started 2 tasks: (task aaaaaaaa1111) (task bbbbbbbb2222).'
        }, ...current.events];
        current.deployments = deployments(2, 0, 0, 2);
        await until(() => lines.length === 3);

        current.running = current.running.map((task) => ({ ...task, healthStatus: 'HEALTHY' }));
        current.deployments = deployments(2, 0, 0, 0, { rolloutState: 'COMPLETED', rolloutStateReason: 'ECS deployment ecs-svc/new completed.' });
        await until(() => lines.length === 4);

        assert.equal(rollout.pollers.size, 1);
        await rollout.handle(serviceEvent('UPDATE_COMPLETE'));
        assert.equal(rollout.pollers.size, 0);

        await sleep(20);
        const calls = current.calls;
        await sleep(50);
        assert.equal(current.calls, calls, 'no polling after UPDATE_COMPLETE');

        assert.deepEqual(lines, [
            'Service: new 0/2 running (0 healthy), 2 pending, 0 failed | old 2 running',
            'Service: (service my-service) has started 2 tasks: (task aaaaaaaa1111) (task bbbbbbbb2222).',
            'Service: new 2/2 running (0 healthy), 0 failed | old 2 running',
            'Service: new 2/2 running (2 healthy), 0 failed | old 0 running | rollout COMPLETED: ECS deployment ecs-svc/new completed.'
        ]);
    } finally {
        rollout.stop();
        Sinon.restore();
    }
});

test('[ecs-rollout] failing rollout', async () => {
    const current = state();
    current.deployments = deployments(0, 2, 0, 2);
    stubECS(current);

    const { lines, rollout } = collect();

    try {
        await rollout.handle(serviceEvent('UPDATE_IN_PROGRESS'));
        await until(() => lines.length === 1);

        current.stopped = [{
            taskArn: TASK + 'a1b2c3d4e5f6',
            stoppedReason: 'Essential container in task exited',
            containers: [{ name: 'api', exitCode: 1 }, { name: 'sidecar' }]
        }];
        current.deployments = deployments(0, 1, 1, 2);
        await until(() => lines.length === 3);
        await polls(current);

        current.stopped.push({
            taskArn: TASK + 'ffffffff0000',
            stoppedReason: 'Task failed to start',
            containers: [{ name: 'api', reason: 'CannotPullContainerError: not found' }]
        });
        current.deployments = deployments(0, 0, 2, 2, { rolloutState: 'FAILED', rolloutStateReason: 'tasks failed to start' });
        await until(() => lines.length === 5);
        await polls(current);

        await rollout.handle(serviceEvent('UPDATE_FAILED'));
        assert.equal(rollout.pollers.size, 0);

        assert.deepEqual(lines, [
            'Service: new 0/2 running (0 healthy), 2 pending, 0 failed | old 2 running',
            'Service: task a1b2c3d4 STOPPED: Essential container in task exited (api: exit 1)',
            'Service: new 0/2 running (0 healthy), 1 pending, 1 failed | old 2 running',
            'Service: task ffffffff STOPPED: Task failed to start (api: CannotPullContainerError: not found)',
            'Service: new 0/2 running (0 healthy), 2 failed | old 2 running | rollout FAILED: tasks failed to start'
        ]);
    } finally {
        rollout.stop();
        Sinon.restore();
    }
});

test('[ecs-rollout] unchanged status and events are printed once', async () => {
    const current = state();
    current.healthCheck = false;
    current.deployments = deployments(1, 1, 0, 2);
    current.running = [{ taskArn: TASK + 'aaaaaaaa1111', healthStatus: 'UNKNOWN' }];
    current.events = [{
        id: 'unhealthy',
        createdAt: new Date(STARTED.getTime() + 1000),
        message: '(service my-service) (task aaaaaaaa1111) is unhealthy in (target-group tg) due to (reason Health checks failed).'
    }];
    stubECS(current);

    const { lines, rollout } = collect();

    try {
        await rollout.handle(serviceEvent('CREATE_IN_PROGRESS', { PhysicalResourceId: undefined }));
        assert.equal(rollout.pollers.size, 0, 'no poller without a physical resource id');

        await rollout.handle(serviceEvent('CREATE_IN_PROGRESS', { ResourceType: 'AWS::SNS::Topic' }));
        await rollout.handle(serviceEvent('CREATE_IN_PROGRESS', { PhysicalResourceId: 'arn:aws:ecs:us-east-1:123456789012:service/my-service' }));
        assert.equal(rollout.pollers.size, 0);

        await rollout.handle(serviceEvent('CREATE_IN_PROGRESS'));
        await rollout.handle(serviceEvent('CREATE_IN_PROGRESS'));
        assert.equal(rollout.pollers.size, 1);

        await polls(current, 5);

        assert.deepEqual(lines, [
            'Service: (service my-service) (task aaaaaaaa1111) is unhealthy in (target-group tg) due to (reason Health checks failed).',
            'Service: new 1/2 running, 1 pending, 0 failed | old 2 running'
        ]);
    } finally {
        rollout.stop();
        Sinon.restore();
    }
});

test('[ecs-rollout] transient errors are tolerated', async () => {
    const current = state();
    current.deployments = deployments(0, 2, 0, 2);
    current.error = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    stubECS(current);

    const { lines, rollout } = collect();

    try {
        await rollout.handle(serviceEvent('UPDATE_IN_PROGRESS'));
        await until(() => current.calls >= 2);
        assert.equal(rollout.pollers.size, 1);
        assert.deepEqual(lines, []);

        delete current.error;
        await until(() => lines.length === 1);
        assert.deepEqual(lines, ['Service: new 0/2 running (0 healthy), 2 pending, 0 failed | old 2 running']);

        current.error = new Error('socket hang up');
        await until(() => rollout.pollers.size === 0);

        const calls = current.calls;
        await sleep(50);
        assert.equal(current.calls, calls, 'poller gives up after repeated failures');
    } finally {
        rollout.stop();
        Sinon.restore();
    }
});

test('[ecs-rollout] final poll on terminal event', async () => {
    const current = state();
    current.deployments = deployments(0, 2, 0, 2);
    stubECS(current);

    const lines: string[] = [];
    const rollout = new ECSRollout({
        ...client,
        pollInterval: 60000,
        write: (msg: string) => { lines.push(stripVTControlCharacters(msg)); }
    });

    try {
        await rollout.handle(serviceEvent('UPDATE_IN_PROGRESS'));
        await until(() => lines.length === 1);

        current.stopped = [{
            taskArn: TASK + 'cccccccc3333',
            stoppedReason: 'Essential container in task exited',
            containers: [{ name: 'api', exitCode: 1 }]
        }];
        current.deployments = deployments(0, 0, 1, 2, { rolloutState: 'FAILED', rolloutStateReason: 'tasks failed to start' });

        await rollout.handle(serviceEvent('UPDATE_FAILED'));
        assert.equal(rollout.pollers.size, 0);

        assert.deepEqual(lines, [
            'Service: new 0/2 running (0 healthy), 2 pending, 0 failed | old 2 running',
            'Service: task cccccccc STOPPED: Essential container in task exited (api: exit 1)',
            'Service: new 0/2 running (0 healthy), 1 failed | old 2 running | rollout FAILED: tasks failed to start'
        ]);

        current.error = new Error('boom');
        await rollout.handle(serviceEvent('UPDATE_IN_PROGRESS'));
        await rollout.handle(serviceEvent('UPDATE_COMPLETE'));
        assert.equal(rollout.pollers.size, 0);
        assert.equal(lines.length, 3);
    } finally {
        rollout.stop();
        Sinon.restore();
    }
});

test('[ecs-rollout] paginates tasks', async () => {
    const current = state();
    current.deployments = deployments(250, 0, 0, 0, { desiredCount: 250 });
    current.running = Array.from({ length: 250 }, (_, i) => ({
        taskArn: TASK + String(i).padStart(12, '0'),
        healthStatus: 'HEALTHY' as const
    }));
    stubECS(current);

    const { lines, rollout } = collect();

    try {
        await rollout.handle(serviceEvent('UPDATE_IN_PROGRESS'));
        await until(() => lines.length === 1);

        assert.deepEqual(lines, [
            'Service: new 250/250 running (250 healthy), 0 failed | old 0 running'
        ]);
    } finally {
        rollout.stop();
        Sinon.restore();
    }
});

test('[ecs-rollout] stop clears all pollers', async () => {
    const current = state();
    current.deployments = deployments(0, 2, 0, 2);
    stubECS(current);

    const { lines, rollout } = collect();

    try {
        await rollout.handle(serviceEvent('UPDATE_IN_PROGRESS'));
        await rollout.handle(serviceEvent('UPDATE_IN_PROGRESS', { LogicalResourceId: 'Worker' }));
        await until(() => lines.length === 2);
        assert.equal(rollout.pollers.size, 2);

        rollout.stop();
        assert.equal(rollout.pollers.size, 0);

        await sleep(20);
        const calls = current.calls;
        await sleep(50);
        assert.equal(current.calls, calls);

        assert.deepEqual(lines.toSorted(), [
            'Service: new 0/2 running (0 healthy), 2 pending, 0 failed | old 2 running',
            'Worker: new 0/2 running (0 healthy), 2 pending, 0 failed | old 2 running'
        ]);
    } finally {
        rollout.stop();
        Sinon.restore();
    }
});

function stubStack(done: () => boolean) {
    const initiated: StackEvent = {
        StackId: 'Stack-123',
        StackName: 'my-stack',
        Timestamp: STARTED,
        EventId: 'start',
        LogicalResourceId: 'my-stack',
        ResourceStatus: 'UPDATE_IN_PROGRESS',
        ResourceType: 'AWS::CloudFormation::Stack',
        ResourceStatusReason: 'User Initiated'
    };
    const StackEvents: StackEvent[] = [initiated];

    let finished = false;
    Sinon.stub(CloudFormationClient.prototype, 'send').callsFake((command) => {
        if (command instanceof DescribeStacksCommand) {
            return Promise.resolve({
                Stacks: [{ StackId: 'Stack-123', StackStatus: finished ? 'UPDATE_COMPLETE' : 'UPDATE_IN_PROGRESS' }]
            });
        } else if (command instanceof DescribeStackEventsCommand) {
            if (StackEvents.length === 1) {
                StackEvents.unshift(serviceEvent('UPDATE_IN_PROGRESS'));
            } else if (!finished && done()) {
                finished = true;
                StackEvents.unshift(
                    { ...initiated, EventId: 'end', ResourceStatus: 'UPDATE_COMPLETE', ResourceStatusReason: undefined },
                    serviceEvent('UPDATE_COMPLETE')
                );
            }
            return Promise.resolve({ StackEvents: [...StackEvents] });
        }
        return Promise.reject(new Error('Unexpected command'));
    });
}

function capture() {
    const lines: string[] = [];
    const output = new Writable({
        write(chunk: Buffer, enc, cb) {
            lines.push(stripVTControlCharacters(chunk.toString()));
            cb();
        }
    });
    return { lines, output };
}

test('[actions.monitor] ecs rollout progress', async () => {
    const current = state();
    current.deployments = deployments(0, 2, 0, 2);
    stubECS(current);
    stubStack(() => current.calls >= 12);

    const { lines, output } = capture();

    try {
        const actions = new Actions(client);
        await actions.monitor('my-stack', { pollInterval: 5, output });

        const calls = current.calls;
        await sleep(50);
        assert.equal(current.calls, calls, 'no polling after monitor resolves');

        assert.equal(lines.length, 5);
        assert.match(lines[0], /^\d\d:\d\d:\d\dZ us-east-1: UPDATE_IN_PROGRESS my-stack: User Initiated\n$/);
        assert.match(lines[1], /^\d\d:\d\d:\d\dZ us-east-1: UPDATE_IN_PROGRESS Service\n$/);
        assert.match(lines[2], /^\d\d:\d\d:\d\dZ us-east-1: {3}Service: new 0\/2 running \(0 healthy\), 2 pending, 0 failed \| old 2 running\n$/);
        assert.match(lines[3], /^\d\d:\d\d:\d\dZ us-east-1: UPDATE_COMPLETE Service\n$/);
        assert.match(lines[4], /^\d\d:\d\d:\d\dZ us-east-1: UPDATE_COMPLETE my-stack\n$/);
    } finally {
        Sinon.restore();
    }
});

test('[actions.monitor] ecs access denied', async () => {
    const current = state();
    current.error = Object.assign(new Error('User is not authorized to perform: ecs:DescribeServices'), { name: 'AccessDeniedException' });
    stubECS(current);

    let polled = 0;
    stubStack(() => ++polled >= 3);

    const { lines, output } = capture();

    try {
        const actions = new Actions(client);
        await actions.monitor('my-stack', { pollInterval: 5, output });

        assert.equal(current.calls, 1, 'poller disabled after access denied');
        assert.equal(lines.length, 4);
        assert.match(lines[0], /UPDATE_IN_PROGRESS my-stack: User Initiated\n$/);
        assert.match(lines[1], /UPDATE_IN_PROGRESS Service\n$/);
        assert.match(lines[2], /UPDATE_COMPLETE Service\n$/);
        assert.match(lines[3], /UPDATE_COMPLETE my-stack\n$/);
    } finally {
        Sinon.restore();
    }
});

test('[actions.monitor] ecs pollers stop on stream error', async () => {
    const current = state();
    current.deployments = deployments(0, 2, 0, 2);
    stubECS(current);

    let failing = false;
    const StackEvents = [serviceEvent('UPDATE_IN_PROGRESS'), {
        EventId: 'start',
        LogicalResourceId: 'my-stack',
        ResourceStatus: 'UPDATE_IN_PROGRESS',
        ResourceType: 'AWS::CloudFormation::Stack',
        ResourceStatusReason: 'User Initiated'
    }];
    Sinon.stub(CloudFormationClient.prototype, 'send').callsFake((command) => {
        if (failing && current.calls >= 6) return Promise.reject(new Error('failure'));
        if (command instanceof DescribeStackEventsCommand) failing = true;
        return Promise.resolve(command instanceof DescribeStacksCommand
            ? { Stacks: [{ StackId: 'Stack-123', StackStatus: 'UPDATE_IN_PROGRESS' }] }
            : { StackEvents });
    });

    const { output } = capture();

    try {
        const actions = new Actions(client);
        await assert.rejects(actions.monitor('my-stack', { pollInterval: 5, output }), Actions.CloudFormationError);

        await sleep(20);
        const calls = current.calls;
        await sleep(50);
        assert.equal(current.calls, calls, 'no polling after monitor rejects');
    } finally {
        Sinon.restore();
    }
});
