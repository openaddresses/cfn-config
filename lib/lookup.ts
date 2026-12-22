import type {
    StackDriftInformation,
    RollbackConfiguration,
    StackResourceSummary
} from '@aws-sdk/client-cloudformation';
import {
    CloudFormationClient,
    DescribeStacksCommand,
    ListStackResourcesCommand,
    GetTemplateCommand
} from '@aws-sdk/client-cloudformation';
import { Readable } from 'stream';
import S3 from '@aws-sdk/client-s3';
import { Template } from './template.js';
import type { CloudFormationTemplate } from './template.js';
import type { CFNConfigClient } from '../index.js';
import path from 'path';
import s3urls from '@openaddresses/s3urls';

class CloudFormationError extends Error {}
class StackNotFoundError extends Error {}
class S3Error extends Error {}
class BucketNotFoundError extends Error {}
class ConfigurationNotFoundError extends Error {}
class InvalidConfigurationError extends Error {}

export interface InfoOutput {
    StackId?: string;
    StackName: string;
    ChangeSetId?: string;
    Description?: string;
    Parameters: Map<string, string>;
    CreationTime: Date;
    LastUpdatedTime?: Date;
    RollbackConfiguration?: RollbackConfiguration;
    StackStatus: string;
    StackStatusReson?: string;
    DisableRollback?: boolean;
    NotificationARNs?: string[];
    TimeoutInMinutes?: number;
    Capabilities: string[];
    Outputs: Map<string, string>;
    RoleARN?: string;
    EnableTerminationProjection?: boolean;
    ParentId?: string;
    RoleId?: string;
    DriftInformation?: StackDriftInformation;
    DeletionTime?: Date;
    Region: string;
    Tags: Map<string, string>;
    StackResources?: StackResourceSummary[];
}

export default class Lookup {
    client: CFNConfigClient;

    constructor(client: CFNConfigClient) {
        this.client = client;
    }

    static CloudFormationError = CloudFormationError;
    static StackNotFoundError = StackNotFoundError;
    static S3Error = S3Error;
    static BucketNotFoundError = BucketNotFoundError;
    static ConfigurationNotFoundError = ConfigurationNotFoundError;
    static InvalidConfigurationError = InvalidConfigurationError;

    /**
     * Lookup an existing CloudFormation stack's parameters
     *
     * @param StackName - the full name of the stack
     */
    async parameters(StackName: string): Promise<Map<string, string>> {
        const info = await this.info(StackName);
        return info.Parameters;
    }

    /**
     * Lookup an existing CloudFormation stack's info
     *
     * @param name - the full name of the stack
     * @param resources - return information about each resource in the stack
     */
    async info(StackName: string, resources = false): Promise<InfoOutput> {
        const cfn = new CloudFormationClient(this.client);

        let data;
        try {
            data = await cfn.send(new DescribeStacksCommand({ StackName }));
        } catch (err) {
            if (errorCode(err) === 'ValidationError' && errorMessage(err).includes('Stack with id')) {
                throw new Lookup.StackNotFoundError(`Stack ${StackName} not found in ${this.client.region}`);
            } else {
                throw new Lookup.CloudFormationError(errorMessage(err));
            }
        }

        const stack = data.Stacks?.[0];
        if (stack === undefined) throw new Lookup.StackNotFoundError(`Stack ${StackName} not found in ${this.client.region}`);

        const stackInfo: InfoOutput = {
            ...stack,
            StackName: stack.StackName ?? '',
            StackStatus: stack.StackStatus ?? '',
            CreationTime: stack.CreationTime ?? new Date(),
            Region: this.client.region,
            Capabilities: stack.Capabilities ?? [],
            Parameters: (stack.Parameters ?? []).reduce((memo, param) => {
                if (param.ParameterKey !== undefined) memo.set(param.ParameterKey, param.ParameterValue ?? '');
                return memo;
            }, new Map<string, string>()),
            Outputs: (stack.Outputs ?? []).reduce((memo, output) => {
                if (output.OutputKey !== undefined) memo.set(output.OutputKey, output.OutputValue ?? '');
                return memo;
            }, new Map<string, string>()),
            Tags: (stack.Tags ?? []).reduce((memo, output) => {
                if (output.Key !== undefined) memo.set(output.Key, output.Value ?? '');
                return memo;
            }, new Map<string, string>())
        };


        if (!resources) return stackInfo;

        let StackResourceSummaries: StackResourceSummary[] = [];

        try {
            let page = await cfn.send(new ListStackResourcesCommand({ StackName }));

            StackResourceSummaries = StackResourceSummaries.concat(page.StackResourceSummaries ?? []);

            while (page.NextToken) {
                page = await cfn.send(new ListStackResourcesCommand({ StackName, NextToken: page.NextToken }));
                StackResourceSummaries = StackResourceSummaries.concat(page.StackResourceSummaries ?? []);
            }

            stackInfo.StackResources = StackResourceSummaries;

            return stackInfo;
        } catch (err) {
            throw new Lookup.CloudFormationError(errorMessage(err));
        }
    }

    /**
     * Lookup an existing CloudFormation stack's template
     *
     * @param StackName - the full name of the stack
     */
    async template(StackName: string): Promise<Template> {
        const cfn = new CloudFormationClient(this.client);

        let data;
        try {
            data = await cfn.send(new GetTemplateCommand({
                StackName,
                // This can potentially return a YAML file if the stack was created by a different deploy tool
                TemplateStage: 'Original'
            }));
        } catch (err) {
            if (errorCode(err) === 'ValidationError' && errorMessage(err).includes('Stack with id')) {
                throw new Lookup.StackNotFoundError(`Stack ${StackName} not found in ${this.client.region}`);
            } else {
                throw new Lookup.CloudFormationError(errorMessage(err));
            }
        }

        try {
            // If this fails the above API probably returned YAML, ask for the processed result
            return new Template(parseTemplateBody(data.TemplateBody));
        } catch {
            try {
                data = await cfn.send(new GetTemplateCommand({
                    StackName,
                    TemplateStage: 'Processed'
                }));

                return new Template(parseTemplateBody(data.TemplateBody));
            } catch (err) {
                if (errorCode(err) === 'ValidationError' && errorMessage(err).includes('Stack with id')) {
                    throw new Lookup.StackNotFoundError(`Stack ${StackName} not found in ${this.client.region}`);
                } else {
                    throw new Lookup.CloudFormationError(errorMessage(err));
                }
            }
        }
    }

    /**
     * Lookup available saved configurations on S3
     *
     * @param name - the base name of the stack (no suffix)
     * @param Bucket - the name of the S3 bucket containing saved configurations
     */
    async configurations(name: string, Bucket: string): Promise<string[]> {
        const region = await this.bucketRegion(Bucket);

        const s3 = new S3.S3Client({
            region,
            credentials: this.client.credentials
        });

        try {
            const data = await s3.send(new S3.ListObjectsCommand({ Bucket, Prefix: name + '/' }));

            if (!data.Contents) return [];

            return data.Contents.filter((obj) => {
                return (obj.Key ?? '').split('.').slice(-2).join('.') === 'cfn.json' && (obj.Size ?? 0) > 0;
            }).map((obj) => {
                return path.basename(obj.Key ?? '', '.cfn.json');
            });
        } catch (err) {
            if (errorCode(err) === 'NoSuchBucket') {
                throw new Lookup.BucketNotFoundError(`S3 bucket ${Bucket} not found in ${region}`);
            } else {
                throw new Lookup.S3Error(errorMessage(err));
            }
        }
    }

    /**
     * Lookup a saved configuration object from S3
     *
     * @param name - the base name of the stack (no suffix)
     * @param Bucket - the name of the S3 bucket containing saved configurations
     * @param config - the name of the saved configuration
     */
    async configuration(name: string, Bucket: string, config: string): Promise<Map<string, string>> {
        const region = await this.bucketRegion(Bucket);

        const s3 = new S3.S3Client({
            region,
            credentials: this.client.credentials
        });

        let data;
        try {
            data = await s3.send(new S3.GetObjectCommand({
                Bucket,
                Key: this.configKey(name, config)
            }));
        } catch (err) {
            if (errorCode(err) === 'NoSuchBucket') {
                throw new Lookup.BucketNotFoundError(`S3 bucket ${Bucket} not found in ${region}`);
            } else if (errorCode(err) === 'NoSuchKey') {
                throw new Lookup.ConfigurationNotFoundError(`Configuration ${config} not found in ${Bucket} in ${region}`);
            } else {
                throw new Lookup.S3Error(errorMessage(err));
            }
        }

        try {
            const params: unknown = JSON.parse(await streamToString(data.Body));
            if (!isStringRecord(params)) throw new Error('Configuration is not an object');

            const parsed = new Map<string, string>();
            for (const [key, value] of Object.entries(params)) {
                parsed.set(key, value);
            }

            return parsed;
        } catch (err) {
            throw new Lookup.InvalidConfigurationError(`Invalid configuration: ${errorMessage(err)}`);
        }
    }

    /**
     * Lookup a default saved configuration by providing an S3 url. This function will
     * silently absorb any failures encountered while fetching or parsing the requested file.
     *
     * @param s3url - a URL pointing to a configuration object on S3
     */
    async defaultConfiguration(s3url: string): Promise<object> {
        const params = s3urls.fromUrl(s3url);

        if (params.Bucket === undefined) return {};

        let region;
        try {
            region = await this.bucketRegion(params.Bucket);
        } catch {
            return {};
        }

        const s3 = new S3.S3Client({
            region,
            credentials: this.client.credentials
        });

        let data;
        try {
            data = await s3.send(new S3.GetObjectCommand(params));
        } catch {
            return {};
        }

        try {
            const parsed: unknown = JSON.parse(await streamToString(data.Body));
            return typeof parsed === 'object' && parsed !== null ? parsed : {};
        } catch {
            return {};
        }
    }

    /**
     * Given a stack name and configuration name, provides the key where the configuration
     * should be stored on S3
     *
     * @param name - the stack's base name (no suffix)
     * @param config - the configuration's name
     * @returns an S3 key
     */
    configKey(name: string, config: string): string {
        return `${name}/${config}.cfn.json`;
    }

    /**
     * Find a bucket's region
     *
     * @param Bucket - the name of the bucket
     */
    async bucketRegion(Bucket: string): Promise<string> {
        const s3 = new S3.S3Client(this.client);

        try {
            const data = await s3.send(new S3.GetBucketLocationCommand({ Bucket }));
            return data.LocationConstraint || 'us-east-1';
        } catch (err) {
            if (errorCode(err) === 'NoSuchBucket') {
                throw new Lookup.BucketNotFoundError(`S3 bucket ${Bucket} not found`);
            } else {
                throw new Lookup.S3Error(errorMessage(err));
            }
        }
    }
}

function errorCode(err: unknown): string | undefined {
    if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
    return typeof err.code === 'string' ? err.code : undefined;
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function isStringRecord(value: unknown): value is Record<string, string> {
    return typeof value === 'object' && value !== null;
}

function isTemplateBody(value: unknown): value is CloudFormationTemplate {
    return typeof value === 'object' && value !== null;
}

function parseTemplateBody(body: string | undefined): CloudFormationTemplate {
    const parsed: unknown = JSON.parse(body ?? '');
    if (!isTemplateBody(parsed)) throw new Error('Template body is not an object');
    return parsed;
}

function streamToString(stream: unknown): Promise<string> {
    if (!(stream instanceof Readable)) return Promise.reject(new Error('Body is not a readable stream'));

    return new Promise((resolve, reject) => {
        const chunks: Uint8Array[] = [];
        stream.on('data', (chunk: Uint8Array) => {
            chunks.push(chunk);
        });
        stream.on('error', reject);
        stream.on('end', () => {
            resolve(Buffer.concat(chunks).toString('utf-8'));
        });
    });
}
