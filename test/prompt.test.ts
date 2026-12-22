import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import * as Sinon from 'sinon';
import inquirer from 'inquirer';
import prompt from '../lib/prompt.js';

type Question = Record<string, unknown>;
type Validate = (value: string) => boolean | string;

afterEach(() => {
    Sinon.restore();
});

function stubPrompt(answers: Record<string, unknown>, check: (question: Question) => void = () => undefined) {
    Sinon.stub(inquirer, 'prompt').callsFake(((question: Question) => {
        check(question);
        return Promise.resolve(answers);
    }) as unknown as typeof inquirer.prompt);
}

function stubConfirm(answer: string, expected: string) {
    stubPrompt({ confirmation: answer }, (question) => {
        assert.equal(question.type, 'input');
        assert.equal(question.name, 'confirmation');
        assert.equal(question.message, expected);
        assert.equal(question.default, undefined);
    });
}

test('[prompt.confirm] single-line, confirm', async () => {
    stubConfirm('y', 'confirm? (y/n)');
    assert.equal(await prompt.confirm('confirm?'), true);
});

test('[prompt.confirm] accepts yes and no in any case', async () => {
    for (const [answer, expected] of [['Yes', true], ['Y', true], [' y ', true], ['n', false], ['NO', false]] as const) {
        stubConfirm(answer, 'confirm? (y/n)');
        assert.equal(await prompt.confirm('confirm?'), expected);
        Sinon.restore();
    }
});

test('[prompt.confirm] multi-line, reject', async () => {
    stubConfirm('n', 'confirm? (y/n)');
    assert.equal(await prompt.confirm('title\nexplanation\nconfirm?'), false);
});

test('[prompt.confirm] only y or n is a valid answer', async () => {
    let validate: Validate | undefined;

    stubPrompt({ confirmation: 'y' }, (question) => {
        validate = question.validate as Validate;
    });

    await prompt.confirm('confirm?');

    assert.ok(validate);

    for (const value of ['y', 'n', 'yes', 'no', 'Y', ' N ']) {
        assert.equal(validate(value), true);
    }

    for (const value of ['', ' ', 'maybe', 'yy', 'nope', '1']) {
        assert.equal(validate(value), 'Please answer y or n');
    }
});

test('[prompt.configuration] success', async () => {
    stubPrompt({ config: 'a' }, (question) => {
        assert.deepEqual(question, {
            type: 'select',
            name: 'config',
            message: 'Saved configurations',
            choices: ['a', 'b', 'New configuration']
        }, 'inquirer called with correct question');
    });

    assert.equal(await prompt.configuration(['a', 'b']), 'a', 'received user selection');
});

test('[prompt.parameters] success', async () => {
    stubPrompt({ questions: 'answers', needsStringify: 6 }, (question) => {
        assert.deepEqual(question, {
            questions: 'passed through'
        }, 'passes through provided questions');
    });

    const answers = await prompt.parameters({ questions: 'passed through' } as unknown as Parameters<typeof prompt.parameters>[0]);

    assert.deepEqual(answers, new Map([
        ['questions', 'answers'],
        ['needsStringify', '6']
    ]), 'received user responses');
});

test('[prompt.input] no default value', async () => {
    stubPrompt({ data: 'answers' }, (question) => {
        assert.deepEqual(question, {
            type: 'input',
            name: 'data',
            default: undefined,
            message: 'what:'
        }, 'asks the right question');
    });

    assert.equal(await prompt.input('what:'), 'answers', 'received user response');
});

test('[prompt.input] with default value', async () => {
    stubPrompt({ data: 'answers' }, (question) => {
        assert.deepEqual(question, {
            type: 'input',
            name: 'data',
            default: 'hibbity',
            message: 'what:'
        }, 'asks the right question');
    });

    assert.equal(await prompt.input('what:', 'hibbity'), 'answers', 'received user response');
});
