import type { StackEvent } from '@aws-sdk/client-cloudformation';
import type {
    AwsCredentialIdentity,
    Provider,
} from '@aws-sdk/types';
import type {
    Deployment,
    Service,
    Task
} from '@aws-sdk/client-ecs';
import {
    ECSClient,
    DescribeServicesCommand,
    DescribeTaskDefinitionCommand,
    DescribeTasksCommand,
    ListTasksCommand
} from '@aws-sdk/client-ecs';
import colorize from 'colors';

export interface ECSRolloutInput {
    region?: string;
    credentials?: AwsCredentialIdentity | Provider<AwsCredentialIdentity>;
    pollInterval?: number;
    write: (msg: string) => void;
}

interface Poller {
    id: string;
    arn: string;
    cluster: string;
    since: number;
    stopped: boolean;
    finishing: boolean;
    pending?: Promise<void>;
    failures: number;
    status: string;
    tasks: Set<string>;
    events: Set<string>;
    healthChecks: Map<string, boolean | undefined>;
    timer?: NodeJS.Timeout;
}

const MAX_FAILURES = 5;
const DENIED = /AccessDenied|Unauthorized|not authorized/i;

export default class ECSRollout {
    ecs: ECSClient;
    pollInterval: number;
    write: (msg: string) => void;
    pollers: Map<string, Poller>;
    denied: boolean;

    constructor(options: ECSRolloutInput) {
        this.ecs = new ECSClient({
            region: options.region,
            credentials: options.credentials
        });
        this.pollInterval = options.pollInterval === undefined || options.pollInterval === 0 ? 10000 : options.pollInterval;
        this.write = options.write;
        this.pollers = new Map();
        this.denied = false;
    }

    /**
     * Start or stop a service poller in response to a CloudFormation stack event
     *
     * @param event - stack event to inspect
     */
    async handle(event: StackEvent): Promise<void> {
        if (event.ResourceType !== 'AWS::ECS::Service' || !event.LogicalResourceId) return;

        const id = event.LogicalResourceId;
        const status = String(event.ResourceStatus);

        if (status.endsWith('_COMPLETE') || status.endsWith('_FAILED')) {
            await this.finish(id);
        } else if (status === 'UPDATE_IN_PROGRESS' || status === 'CREATE_IN_PROGRESS') {
            this.start(id, event.PhysicalResourceId, event.Timestamp);
        }
    }

    /**
     * Stop a single service poller, or all pollers if no id is given
     *
     * @param id - logical resource id of the service
     */
    stop(id?: string) {
        for (const poller of this.pollers.values()) {
            if (id !== undefined && poller.id !== id) continue;
            poller.stopped = true;
            clearTimeout(poller.timer);
            this.pollers.delete(poller.id);
        }
    }

    /**
     * Poll a service one last time, then stop its poller
     *
     * @param id - logical resource id of the service
     */
    async finish(id: string): Promise<void> {
        const poller = this.pollers.get(id);
        if (!poller) return;

        poller.finishing = true;
        clearTimeout(poller.timer);
        await poller.pending;

        if (!poller.stopped) {
            try {
                const lines = await this.describe(poller);
                if (!poller.stopped) {
                    for (const line of lines) this.write(poller.id + ': ' + line);
                }
            } catch {
                // informational only
            }
        }

        if (this.pollers.get(id) === poller) this.stop(id);
    }

    start(id: string, arn?: string, since?: Date) {
        if (this.denied || !arn) return;

        const cluster = /^arn:[^:]+:ecs:[^:]*:[^:]*:service\/([^/]+)\/[^/]+$/.exec(arn)?.[1];
        if (!cluster) return;

        const existing = this.pollers.get(id);
        if (existing?.arn === arn) return;
        if (existing) this.stop(id);

        const poller: Poller = {
            id,
            arn,
            cluster,
            since: (since ?? new Date()).getTime(),
            stopped: false,
            finishing: false,
            failures: 0,
            status: '',
            tasks: new Set(),
            events: new Set(),
            healthChecks: new Map()
        };

        this.pollers.set(id, poller);
        poller.pending = this.poll(poller);
    }

    async poll(poller: Poller) {
        try {
            const lines = await this.describe(poller);
            if (poller.stopped) return;
            poller.failures = 0;
            for (const line of lines) this.write(poller.id + ': ' + line);
        } catch (err) {
            if (poller.stopped) return;

            const name = err instanceof Error ? err.name + ' ' + err.message : String(err);
            if (DENIED.test(name)) {
                this.denied = true;
                this.stop();
                return;
            }

            poller.failures++;
            if (poller.failures >= MAX_FAILURES) {
                this.stop(poller.id);
                return;
            }
        }

        if (poller.finishing) return;
        poller.timer = setTimeout(() => { poller.pending = this.poll(poller); }, this.pollInterval);
    }

    async describe(poller: Poller): Promise<string[]> {
        const res = await this.ecs.send(new DescribeServicesCommand({
            cluster: poller.cluster,
            services: [poller.arn]
        }));

        const service = res.services?.[0];
        if (!service) return [];

        const lines: string[] = [];
        const deployments = service.deployments ?? [];
        const primary = deployments.find((deployment) => deployment.status === 'PRIMARY');

        let status = '';
        if (primary?.id) {
            const running = await this.tasks(poller, primary.id, 'RUNNING');
            const stopped = await this.tasks(poller, primary.id, 'STOPPED');
            const healthy = await this.healthy(poller, primary, running);

            for (const task of stopped) {
                if (!task.taskArn || poller.tasks.has(task.taskArn)) continue;
                poller.tasks.add(task.taskArn);
                lines.push(stoppedLine(task));
            }

            status = statusLine(primary, deployments, healthy);
        }

        lines.push(...eventLines(poller, service));

        if (status && status !== poller.status) {
            poller.status = status;
            lines.push(status);
        }

        return lines;
    }

    async tasks(poller: Poller, startedBy: string, desiredStatus: 'RUNNING' | 'STOPPED'): Promise<Task[]> {
        const found: Task[] = [];
        let nextToken: string | undefined;

        do {
            const list = await this.ecs.send(new ListTasksCommand({
                cluster: poller.cluster,
                startedBy,
                desiredStatus,
                nextToken
            }));
            nextToken = list.nextToken;

            const tasks = (list.taskArns ?? []).filter((arn) => {
                return desiredStatus !== 'STOPPED' || !poller.tasks.has(arn);
            });

            for (let i = 0; i < tasks.length; i += 100) {
                const res = await this.ecs.send(new DescribeTasksCommand({
                    cluster: poller.cluster,
                    tasks: tasks.slice(i, i + 100)
                }));
                found.push(...(res.tasks ?? []));
            }
        } while (nextToken);

        return found;
    }

    async healthy(poller: Poller, primary: Deployment, tasks: Task[]): Promise<number | undefined> {
        const count = tasks.filter((task) => task.healthStatus === 'HEALTHY').length;
        const taskDefinition = primary.taskDefinition ?? '';

        if (!poller.healthChecks.has(taskDefinition)) {
            let checked: boolean | undefined;
            try {
                const res = await this.ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition }));
                checked = (res.taskDefinition?.containerDefinitions ?? []).some((container) => container.healthCheck);
            } catch {
                checked = undefined;
            }
            poller.healthChecks.set(taskDefinition, checked);
        }

        const checked = poller.healthChecks.get(taskDefinition);
        if (checked === false) return undefined;
        if (checked === undefined && !tasks.some((task) => task.healthStatus && task.healthStatus !== 'UNKNOWN')) return undefined;

        return count;
    }
}

function statusLine(primary: Deployment, deployments: Deployment[], healthy?: number): string {
    const failed = primary.failedTasks ?? 0;
    const pending = primary.pendingCount ?? 0;
    const old = deployments
        .filter((deployment) => deployment.status !== 'PRIMARY')
        .reduce((sum, deployment) => sum + (deployment.runningCount ?? 0), 0);

    let msg = 'new ' + (primary.runningCount ?? 0) + '/' + (primary.desiredCount ?? 0) + ' running';
    if (healthy !== undefined) msg += ' (' + healthy + ' healthy)';
    if (pending) msg += ', ' + pending + ' pending';
    msg += ', ' + (failed ? colorize.red(failed + ' failed') : '0 failed');
    msg += ' | old ' + old + ' running';

    const rollout = primary.rolloutState;
    if (rollout && rollout !== 'IN_PROGRESS') {
        let state = 'rollout ' + rollout;
        if (primary.rolloutStateReason) state += ': ' + primary.rolloutStateReason;
        msg += ' | ' + (rollout === 'FAILED' ? colorize.red(state) : colorize.green(state));
    }

    return msg;
}

function stoppedLine(task: Task): string {
    const id = (task.taskArn ?? '').split('/').pop()?.slice(0, 8) ?? '';

    const containers = (task.containers ?? [])
        .map((container) => {
            const detail = [];
            if (container.exitCode !== undefined) detail.push('exit ' + container.exitCode);
            if (container.reason) detail.push(container.reason);
            return detail.length > 0 ? container.name + ': ' + detail.join(', ') : '';
        })
        .filter(Boolean);

    let msg = 'task ' + id + ' STOPPED';
    if (task.stoppedReason) msg += ': ' + task.stoppedReason;
    if (containers.length > 0) msg += ' (' + containers.join('; ') + ')';

    return colorize.red(msg);
}

function eventLines(poller: Poller, service: Service): string[] {
    const lines: string[] = [];

    for (const event of (service.events ?? []).toReversed()) {
        if (!event.id || !event.message || poller.events.has(event.id)) continue;
        poller.events.add(event.id);
        if (!event.createdAt || event.createdAt.getTime() < poller.since) continue;
        lines.push(event.message);
    }

    return lines;
}
