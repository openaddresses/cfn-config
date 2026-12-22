import inquirer from 'inquirer';

type InquirerQuestions = Parameters<typeof inquirer.prompt>[0];

export default class Prompt {
    /**
     * Confirm an action, requiring an explicit y or n
     *
     * @param message - a question for the user to answer yes or no
     */
    static async confirm(message: string): Promise<boolean> {
        const lines = message.split('\n');

        if (lines.length > 1) {
            message = lines.pop() ?? '';
            lines.unshift('');
            lines.push('');
            process.stdout.write(lines.join('\n'));
        }

        const answers = await inquirer.prompt<{ confirmation: string }>({
            type: 'input',
            name: 'confirmation',
            message: `${message} (y/n)`,
            validate: (value: string) => /^(y|yes|n|no)$/i.test(value.trim()) || 'Please answer y or n'
        });

        return /^y/i.test(answers.confirmation.trim());
    }

    /**
     * Prompt the user for text input
     *
     * @param message - the message to prompt
     * @param [def] - a default value
     */
    static async input(message: string, def?: string): Promise<string> {
        const answers = await inquirer.prompt<{ data: string }>({
            type: 'input',
            name: 'data',
            message: message,
            default: def
        });

        return answers.data;
    }

    /**
     * Prompt the user to select a saved configuration
     *
     * @param configs - names of available saved configurations
     */
    static async configuration(configs: string[]): Promise<string> {
        const answers = await inquirer.prompt<{ config: string }>({
            type: 'select',
            name: 'config',
            message: 'Saved configurations',
            choices: ([] as string[]).concat(configs, ['New configuration'])
        });

        return answers.config;
    }

    /**
     * Prompt user for CloudFormation template parameters
     *
     * @param questions - inquirer questions for a CloudFormation stack's parameters
     */
    static async parameters(questions: InquirerQuestions): Promise<Map<string, string>> {
        const answers = await inquirer.prompt<Record<string, unknown>>(questions);

        const result = new Map<string, string>();

        for (const [key, value] of Object.entries(answers)) {
            result.set(key, String(value));
        }

        return result;
    }
}
