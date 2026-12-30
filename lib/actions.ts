import type { CFNConfigClient } from '../index.js';
import crypto from 'crypto';
import stream from 'stream';
import { randomUUID } from 'crypto';
import s3urls from '@openaddresses/s3urls';
import eventStream from './cfstream.js';
import ECSRollout from './ecs-rollout.js';
import Lookup from './lookup.js';
import type {
    Tag,
    Change,
    Parameter,
    StackEvent,
    OperationEvent,
    CreateChangeSetCommandInput,
    DescribeChangeSetCommandOutput,
    DescribeEventsCommandOutput,
} from '@aws-sdk/client-cloudformation';
import {
    Capability,
    ChangeSetType,
    DeploymentMode,
    CloudFormationClient,
    CreateChangeSetCommand,
    DescribeChangeSetCommand,
    DescribeEventsCommand,
    ValidateTemplateCommand,
    DeleteStackCommand,
    ExecuteChangeSetCommand,
    CancelUpdateStackCommand
} from '@aws-sdk/client-cloudformation';

import S3 from '@aws-sdk/client-s3';
import colorize from 'colors';

type StatusColor = 'yellow' | 'red' | 'green' | 'grey' | 'gray';

const colors = new Map<string, StatusColor>([
    ['CREATE_IN_PROGRESS', 'yellow'],
    ['CREATE_FAILED', 'red'],
    ['CREATE_COMPLETE', 'green'],
    ['DELETE_IN_PROGRESS', 'yellow'],
    ['DELETE_FAILED', 'red'],
    ['DELETE_COMPLETE', 'grey'],
    ['DELETE_SKIPPED', 'red'],
    ['UPDATE_IN_PROGRESS', 'yellow'],
    ['UPDATE_COMPLETE_CLEANUP_IN_PROGRESS', 'yellow'],
    ['UPDATE_FAILED', 'red'],
    ['UPDATE_COMPLETE', 'green'],
    ['ROLLBACK_IN_PROGRESS', 'red'],
    ['ROLLBACK_COMPLETE', 'red'],
    ['ROLLBACK_FAILED', 'red'],
    ['UPDATE_ROLLBACK_COMPLETE', 'gray'],
    ['UPDATE_ROLLBACK_FAILED', 'red'],
    ['UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS', 'yellow'],
    ['UPDATE_ROLLBACK_IN_PROGRESS', 'yellow']
]);

export interface MonitorOptions {
    pollInterval?: number;
    output?: NodeJS.WritableStream;
}

export interface ChangeSetDetail {
    id: string;
    status: string;
    execution: string;
    reason?: string;
    changes: ChangeSetDetailChange[];
    failures?: ChangeSetFailure[];
}

export interface ChangeSetFailure {
    name: string;
    type: string;
    check: string;
    reason: string;
    path?: string;
}

export interface ChangeSetDetailChange {
    id: string;
    name: string;
    type: string;
    action: string;
    replacement: boolean;
}

class CloudFormationError extends Error {}
class BucketNotFoundError extends Error {}
class S3Error extends Error {}
class ChangeSetNotExecutableError extends Error {
    status?: string;
    execution?: string;
    reason?: string;
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function errorCode(err: unknown): unknown {
    if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
    return err.code;
}

/**
 * @class
 */
export default class Actions {
    client: CFNConfigClient;

    constructor(client: CFNConfigClient) {
        this.client = client;
    }

    static CloudFormationError = CloudFormationError;
    static BucketNotFoundError = BucketNotFoundError;
    static S3Error = S3Error;
    static ChangeSetNotExecutableError = ChangeSetNotExecutableError;

    /**
     * Determine what will change about an existing CloudFormation stack by
     * performing a specific update
     *
     * @param name - the name of the existing stack to update
     * @param changeSetType - the type of changeset, either UPDATE or CREATE
     * @param templateUrl - the URL for the template on S3
     * @param parameters - parameters for the ChangeSet
     * @param Tags - Tags to be applied to all resources in the stack
     * @param expand - Set CAPABILITY_AUTO_EXPAND
     * @param driftAware - Set DeploymentMode REVERT_DRIFT on updates
     * @param roleArn - IAM Service Role CloudFormation assumes to perform the operation
     */
    async diff(name: string, desc: string, changeSetType: ChangeSetType, templateUrl: string, parameters: Parameter[], tags: Tag[], expand = false, driftAware = false, roleArn?: string): Promise<ChangeSetDetail> {
        const cfn = new CloudFormationClient(this.client);
        const changeSetParameters = changeSet(name, desc, changeSetType, templateUrl, parameters, expand, tags, driftAware, roleArn);

        try {
            await cfn.send(new CreateChangeSetCommand(changeSetParameters));
        } catch (err) {
            throw new Actions.CloudFormationError(errorMessage(err));
        }

        try {
            const data = await describeChangeset(cfn, name, changeSetParameters.ChangeSetName);

            const details: ChangeSetDetail = {
                id: data.ChangeSetName ?? '',
                status: data.Status ?? '',
                execution: data.ExecutionStatus ?? '',
                changes: []
            };

            if (data.Changes) {
                details.changes = data.Changes.map((change: Change) => {
                    const rc = change.ResourceChange;
                    return {
                        id: rc?.PhysicalResourceId ?? '',
                        name: rc?.LogicalResourceId ?? '',
                        type: rc?.ResourceType ?? '',
                        action: rc?.Action ?? '',
                        replacement: rc?.Replacement === 'True'
                    };
                });
            }

            if (data.Status === 'FAILED') {
                details.reason = data.StatusReason;
                details.failures = await describeFailures(cfn, name, changeSetParameters.ChangeSetName);
            }

            return details;
        } catch (err) {
            throw new Actions.CloudFormationError(errorMessage(err));
        }
    }

    /**
     * Execute a ChangeSet in order to perform an update on an existing CloudFormation stack
     *
     * @param name - the name of the existing stack to update
     * @param changesetId - the name or ARN of an existing changeset
     */
    async executeChangeSet(name: string, changesetId: string) {
        const cfn = new CloudFormationClient(this.client);

        let data;
        try {
            data = await describeChangeset(cfn, name, changesetId);
        } catch (err) {
            throw new Actions.CloudFormationError(errorMessage(err));
        }

        if (data.ExecutionStatus !== 'AVAILABLE') {
            const err = new Actions.ChangeSetNotExecutableError('Cannot execute changeset');
            err.execution = data.ExecutionStatus;
            err.status = data.Status;
            err.reason = data.StatusReason;
            throw err;
        }

        try {
            await cfn.send(new ExecuteChangeSetCommand({
                StackName: name,
                ChangeSetName: changesetId
            }));
        } catch (err) {
            throw new Actions.CloudFormationError(errorMessage(err));
        }
    }

    /**
     * Delete an existing CloudFormation stack
     *
     * @param name - the name of the existing stack to update
     * @param roleArn - IAM Service Role CloudFormation assumes to perform the operation
     */
    async delete(name: string, roleArn?: string) {
        const cfn = new CloudFormationClient(this.client);

        try {
            await cfn.send(new DeleteStackCommand({
                StackName: name,
                ...(roleArn ? { RoleARN: roleArn } : {})
            }));
        } catch (err) {
            throw new Actions.CloudFormationError(errorMessage(err));
        }
    }

    /**
     * Monitor a stack throughout a create, delete, or update
     *
     * @param StackName - the full name of the existing stack to update
     * @param options - monitor options
     * @param options.pollInterval - milliseconds between polls
     * @param options.output - stream to write progress to
     */
    monitor(StackName: string, options: MonitorOptions = {}) {
        return new Promise((resolve, reject) => {
            const output = options.output ?? process.stdout;
            const prefix = () => currentTime() + ' ' + this.client.region + ': ';

            const rollout = new ECSRollout({
                ...this.client,
                pollInterval: options.pollInterval,
                write: (msg: string) => { output.write(prefix() + '  ' + msg + '\n'); }
            });

            const events = eventStream(StackName, { ...this.client, pollInterval: options.pollInterval })
                .on('error', (err: Error) => {
                    rollout.stop();
                    reject(new Actions.CloudFormationError(err.message));
                });

            const stringify = new stream.Transform({ objectMode: true });
            stringify._transform = (event: StackEvent, enc: BufferEncoding, cb: stream.TransformCallback) => {
                const status = String(event.ResourceStatus);
                const color = colors.get(status);
                let msg = (color ? colorize[color](status) : 'undefined') + ' ' + event.LogicalResourceId;
                if (event.ResourceStatusReason) msg += ': ' + event.ResourceStatusReason;
                void rollout.handle(event).finally(() => { cb(null, prefix() + msg + '\n'); });
            };

            events.pipe(stringify).pipe(output, { end: false });
            stringify.on('end', () => {
                rollout.stop();
                resolve(undefined);
            });
        });
    }

    /**
     * Cancel a deployment to a stack, rolling it back
     *
     * @param StackName - the full name of the existing stack to update
     */
    async cancel(StackName: string) {
        const cfn = new CloudFormationClient(this.client);

        try {
            await cfn.send(new CancelUpdateStackCommand({ StackName }));
        } catch (err) {
            throw new Actions.CloudFormationError(errorMessage(err));
        }
    }

    /**
     * Validate a CloudFormation template
     *
     * @param TemplateURL - the URL for the template on S3
     */
    async validate(TemplateURL: string) {
        const cfn = new CloudFormationClient(this.client);

        try {
            await cfn.send(new ValidateTemplateCommand({ TemplateURL }));
        } catch (err) {
            throw new Actions.CloudFormationError(errorMessage(err));
        }
    }

    /**
     * Save a CloudFormation stack's configuration to S3
     *
     * @param baseName - the base name of the stack (no suffix)
     * @param stackName - the deployed name of the stack
     * @param bucket - the name of the S3 bucket to save the configuration into
     * @param parameters - name/value pairs defining the stack configuration to save
     */
    async saveConfiguration(baseName: string, stackName: string, bucket: string, parameters: Map<string, string>) {
        const lookup = new Lookup(this.client);
        const region = await lookup.bucketRegion(bucket);

        const s3 = new S3.S3Client({
            region,
            credentials: this.client.credentials
        });

        const params: S3.PutObjectCommandInput = {
            Bucket: bucket,
            Key: lookup.configKey(baseName, stackName),
            Body: JSON.stringify(Object.fromEntries(parameters)),
        };

        try {
            await s3.send(new S3.PutObjectCommand(params));
        } catch (err) {
            if (errorCode(err) === 'NoSuchBucket') {
                throw new Actions.BucketNotFoundError(`S3 bucket ${bucket} not found in ${region}`);
            } else {
                throw new Actions.S3Error(errorMessage(err));
            }
        }
    }

    /**
     * Save a CloudFormation template to S3
     *
     * @param templateUrl - an S3 URL where the template will be saved in the format of <bucket>.s3.<region>.amazonaws.com<?.cn>
     * @param templateBody - the CloudFormation template as a JSON string
     */
    async saveTemplate(templateUrl: string, templateBody: string) {
        const host = URL.canParse(templateUrl) ? new URL(templateUrl).host : '';

        const regionMatch = host.match(/\.s3\.(dualstack\.)?(.*?)\.amazonaws\.com/);
        const region = regionMatch ? regionMatch[2] : 'us-east-1';

        // If the template is too large, remove excess whitespace/indentation
        if (templateBody.length > 460800) {
            templateBody = JSON.stringify(JSON.parse(templateBody));
        }

        const s3 = new S3.S3Client(this.client);

        const params = Object.assign({
            Body: templateBody
        }, s3urls.fromUrl(templateUrl));

        try {
            await s3.send(new S3.PutObjectCommand(params));
        } catch (err) {
            console.error(err);

            if (errorCode(err) === 'NoSuchBucket') {
                throw new Actions.BucketNotFoundError(`S3 bucket ${params.Bucket} not found in ${region}`);
            } else {
                throw new Actions.S3Error(errorMessage(err));
            }
        }
    }

    /**
     * Create an S3 URL for a template
     *
     * @param bucket - the bucket in which the template will be placed
     * @param name - the base name of the stack
     * @returns an S3 URL where the template will be saved
     */
    async templateUrl(bucket: string, name: string): Promise<string> {
        const lookup = new Lookup(this.client);
        const region = await lookup.bucketRegion(bucket);
        const key = randomUUID() + '-' + name + '.template.json';

        let host = `https://${bucket}.s3.dualstack.${region}.amazonaws.com`;

        if (region.startsWith('cn-')) {
            host = host + '.cn';
        }

        return [host, key].join('/');
    }

}

/**
 * Poll changeset until it has reached a completed state.
 *
 * @private
 * @param {object} cfn - a cloudformation client object
 * @param {string} name - the name of the existing stack to update
 * @param {string} changesetId - the name or ARN of an existing changeset
 */
async function describeChangeset(cfn: CloudFormationClient, name: string, changesetId: string) {
    let changesetDescriptions;
    let changes: Change[] = [];

    let nextToken: string | undefined;
    for (;;) {
        const data: DescribeChangeSetCommandOutput = await cfn.send(new DescribeChangeSetCommand({
            ChangeSetName: changesetId,
            StackName: name,
            NextToken: nextToken
        }));

        changesetDescriptions = data;

        if (data.Status === 'CREATE_COMPLETE' || data.Status === 'FAILED' || data.Status === 'DELETE_COMPLETE') {
            changes = changes.concat(data.Changes ?? []);
            if (!data.NextToken) break;
        }

        nextToken = data.NextToken === '' ? undefined : data.NextToken;
        await sleep(1000);
    }

    if (changes.length > 0) changesetDescriptions.Changes = changes;
    return changesetDescriptions;
}

/**
 * Collect failed events (Early Validation, Hook and provisioning errors)
 * for a changeset that ended in a FAILED state.
 *
 * @private
 * @param {object} cfn - a cloudformation client object
 * @param {string} name - the name of the stack
 * @param {string} changesetId - the name or ARN of the failed changeset
 */
async function describeFailures(cfn: CloudFormationClient, name: string, changesetId: string): Promise<ChangeSetFailure[]> {
    const events: OperationEvent[] = [];

    try {
        let nextToken: string | undefined;
        do {
            const data: DescribeEventsCommandOutput = await cfn.send(new DescribeEventsCommand({
                StackName: name,
                ChangeSetName: changesetId,
                Filters: { FailedEvents: true },
                NextToken: nextToken
            }));

            events.push(...(data.OperationEvents ?? []));
            nextToken = data.NextToken;
        } while (nextToken);
    } catch {
        return [];
    }

    return events
        .filter((event) => event.EventType !== 'STACK_EVENT' && event.EventType !== 'PROGRESS_EVENT')
        .map((event) => {
            const failure: ChangeSetFailure = {
                name: event.LogicalResourceId ?? '',
                type: event.ResourceType ?? '',
                check: event.ValidationName ?? event.HookType ?? event.EventType ?? '',
                reason: event.ValidationStatusReason ?? event.HookStatusReason ?? event.ResourceStatusReason ?? ''
            };
            if (event.ValidationPath) failure.path = event.ValidationPath;
            return failure;
        });
}

function sleep(ms: number): Promise<undefined> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}


/**
 * Build ChangeSet object for CloudFormation requests
 *
 * @private
 * @param {string} StackName - the name of the stack
 * @param {string} ChangeSetType - the type of changeset, either UPDATE or CREATE
 * @param {string} TemplateURL - the URL for the template on S3
 * @param {object} Parameters - parameters for the ChangeSet
 * @param {Boolean} expand - Set CAPABILITY_AUTO_EXPAND
 * @param {Array} [Tags=[]] - Tags to be applied to all resources in the stack
 * @returns {object} changeset - an object for use in ChangeSet requests that create/update a stack
 */
function changeSet(
    StackName: string,
    Description: string,
    ChangeSetType: ChangeSetType,
    TemplateURL: string,
    Parameters: Parameter[],
    expand: boolean,
    Tags: Tag[] = [],
    driftAware = false,
    roleArn?: string
): CreateChangeSetCommandInput & { ChangeSetName: string } {
    const ChangeSetName = 'a' + crypto.randomBytes(16).toString('hex');

    const Capabilities: Capability[] = [
        Capability.CAPABILITY_IAM,
        Capability.CAPABILITY_NAMED_IAM
    ];
    if (expand) Capabilities.push(Capability.CAPABILITY_AUTO_EXPAND);

    const base: CreateChangeSetCommandInput & { ChangeSetName: string } = {
        StackName,
        ChangeSetName,
        Capabilities,
        ChangeSetType,
        TemplateURL,
        Parameters,
        Description: Description.trim().length > 0 ? Description : StackName,
        Tags
    };

    if (driftAware && ChangeSetType === 'UPDATE') base.DeploymentMode = DeploymentMode.REVERT_DRIFT;
    if (roleArn) base.RoleARN = roleArn;

    return base;
}

function currentTime() {
    const now = new Date();
    const hour = ('00' + now.getUTCHours()).slice(-2);
    const min = ('00' + now.getUTCMinutes()).slice(-2);
    const sec = ('00' + now.getUTCSeconds()).slice(-2);
    return [hour, min, sec].join(':') + 'Z';
}
