import fs from 'fs/promises';
import type { CFNConfigClient } from '../index.js';
import s3urls from '@openaddresses/s3urls';
import {
    S3Client,
    GetObjectCommand,
    GetBucketLocationCommand
} from '@aws-sdk/client-s3';

interface CloudFormationParameter {
    Type: string;
    Default?: string;
    Description?: string;
    AllowedPattern?: string;
    AllowedValues?: string[];
    NoEcho?: boolean;
    MinLength?: number | string;
    MaxLength?: number | string;
    MinValue?: number | string;
    MaxValue?: number | string;
    [x: string]: unknown;
}

interface TemplateQuestion {
    name: string;
    choices?: string[];
    default?: string;
    message: string;
    type: 'password' | 'select' | 'input';
    validate: (input: string) => boolean;
    filter?: (input: string) => string;
}

export interface CloudFormationTemplate {
    Description?: string;
    Parameters?: {
        [x: string]: CloudFormationParameter;
    };
    Resources?: {
        [x: string]: object;
    };
    Metadata?: object;
    Outputs?: object;
    Mappings?: object;
    [x: string]: unknown;
}

export class Template {
    body: CloudFormationTemplate;
    parameters: Map<string, string>
    constructor(body: CloudFormationTemplate = {}) {
        if (!body.Description) body.Description = '';
        body.Parameters ??= {};
        body.Resources ??= {};
        if (!body.Outputs) body.Resources = {};

        this.body = body;

        this.parameters = new Map();
    }
}

function message(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function isTemplate(body: unknown): body is CloudFormationTemplate {
    return typeof body === 'object' && body !== null;
}

function isBuilder(body: unknown): body is (options?: unknown) => unknown {
    return typeof body === 'function';
}

function isModule(imported: unknown): imported is { default: unknown } {
    return typeof imported === 'object' && imported !== null && 'default' in imported;
}

function isStream(body: unknown): body is { transformToString: () => Promise<string> } {
    return typeof body === 'object' && body !== null && 'transformToString' in body && typeof body.transformToString === 'function';
}

async function text(body: unknown): Promise<string> {
    if (typeof body === 'string') return body;
    if (body instanceof Uint8Array) return Buffer.from(body).toString();
    if (isStream(body)) return body.transformToString();
    return '';
}

function parse(templatePath: URL, body: string): CloudFormationTemplate {
    let parsed: unknown;

    try {
        parsed = JSON.parse(body);
    } catch (err) {
        throw new InvalidTemplateError(`Failed to parse ${templatePath}: ${message(err)}`, { cause: err });
    }

    if (!isTemplate(parsed)) throw new InvalidTemplateError(`Failed to parse ${templatePath}: not an object`);

    return parsed;
}

class NotFoundError extends Error {}
class InvalidTemplateError extends Error {}
class KmsError extends Error {}

export default class TemplateReader {
    client: CFNConfigClient;

    constructor(client: CFNConfigClient) {
        this.client = client;
    }

    static NotFoundError = NotFoundError;
    static InvalidTemplateError = InvalidTemplateError;
    static KmsError = KmsError;

    /**
     * Read a template from a local file or from S3
     *
     * @param templatePath - the absolute path to a local file or an S3 url
     * @param [options] - an object to pass as the first argument to async templates
     */
    async read(templatePath: URL, options?: unknown): Promise<Template> {
        if (!(templatePath instanceof URL)) throw new TypeError('templatePath must be of type URL');

        const params = s3urls.fromUrl(String(templatePath));

        if (!params.Bucket || !params.Key) {
            try {
                await fs.stat(templatePath);
            } catch (err) {
                throw new TemplateReader.NotFoundError(`${templatePath} does not exist: ${message(err)}`, { cause: err });
            }

            if (!String(templatePath).endsWith('.js')) {
                return new Template(parse(templatePath, String(await fs.readFile(templatePath))));
            }

            let templateBody: unknown;

            try {
                const imported: unknown = await import(templatePath.pathname);
                templateBody = isModule(imported) ? imported.default : undefined;
            } catch (err) {
                throw new TemplateReader.InvalidTemplateError(`Failed to parse ${templatePath}: ${message(err)}`, { cause: err });
            }

            if (isBuilder(templateBody)) {
                templateBody = await templateBody(options);
            }

            return new Template(isTemplate(templateBody) ? templateBody : undefined);
        }

        let s3 = new S3Client(this.client);

        try {
            await s3.send(new GetBucketLocationCommand({
                Bucket: params.Bucket
            }));
        } catch (err) {
            throw new TemplateReader.NotFoundError(`${templatePath} could not be loaded - S3 responded with ${message(err)}`, { cause: err });
        }

        s3 = new S3Client(this.client);

        let data;
        try {
            data = await s3.send(new GetObjectCommand(params));
        } catch (err) {
            throw new TemplateReader.NotFoundError(`${templatePath} could not be loaded - S3 responded with ${message(err)}`, { cause: err });
        }

        return new Template(parse(templatePath, await text(data.Body)));
    }

    /**
     * Create questions for each Parameter in a CloudFormation template
     *
     * @param {object} templateBody - a parsed CloudFormation template
     */
    questions(template: Template, defaults: Map<string, string> = new Map()): TemplateQuestion[] {
        return Object.entries(template.body.Parameters ?? {}).map(([name, parameter]) => {

            const question: TemplateQuestion = {
                name,
                choices: parameter.AllowedValues,
                default: parameter.Default,
                message: name,
                type: 'input',
                validate: (input: string) => {
                    let valid = true;
                    if ('MinLength' in parameter) valid = valid && input.length >= Number(parameter.MinLength);
                    if ('MaxLength' in parameter) valid = valid && input.length <= Number(parameter.MaxLength);
                    if ('MinValue' in parameter) valid = valid && Number(input) >= Number(parameter.MinValue);
                    if ('MaxValue' in parameter) valid = valid && Number(input) <= Number(parameter.MaxValue);
                    if (parameter.AllowedPattern) valid = valid && (new RegExp(parameter.AllowedPattern)).test(input);
                    if (parameter.Type === 'List<Number>') valid = valid && input.split(',').every((num) => {
                        return num.trim() !== '' && !Number.isNaN(Number(num));
                    });

                    return valid;
                }
            };

            if (parameter.Description) question.message += '. ' + parameter.Description;
            question.message += ':';

            question.type = (() => {
                if (parameter.NoEcho) return 'password';
                if (parameter.AllowedValues) return 'select';
                return 'input';
            })();

            const existing = defaults.get(name);

            if (existing !== undefined && (!question.choices || question.choices.includes(existing))) {
                question.default = existing;
            }

            if (parameter.NoEcho && existing !== undefined) {
                question.message = question.message.replace(/:$/, ' [****]:');
                question.filter = (input: string) => input === '' ? existing : input;
            }

            return question;
        });
    }
}
