import { Readable } from 'stream';
import {
    CloudFormationClient,
    DescribeStackEventsCommand,
    DescribeStacksCommand
} from '@aws-sdk/client-cloudformation';
import type {
    AwsCredentialIdentity,
    Provider,
} from '@aws-sdk/types';

export interface CFStreamInput {
    region?: string;
    credentials?: AwsCredentialIdentity | Provider<AwsCredentialIdentity>;
    pollInterval?: number;
    lastEventId?: string;
}

export default function(stackName: string, options: CFStreamInput = {}) {
    const cfn = new CloudFormationClient(options);

    const stream = new Readable({ objectMode: true });
    const pollInterval = options.pollInterval === undefined || options.pollInterval === 0 ? 10000 : options.pollInterval;
    const seen = new Map();

    let describing = false;
    let complete = false;
    let stackId = stackName;
    let events: object[] = [];


    if (options.lastEventId) {
        seen.set(options.lastEventId, true);
    }

    stream._read = function() {
        if (describing || complete) return;
        void describeStack();
    };

    async function describeEvents(nextToken?: string) {
        if (describing) return;
        describing = true;
        // Describe stacks using stackId (ARN) as CF stacks are actually
        // not unique by name.
        try {
            const data = await cfn.send(new DescribeStackEventsCommand({
                StackName: stackId,
                NextToken: nextToken
            }));
            describing = false;

            const stackEvents = data.StackEvents ?? [];

            let i;
            for (i = 0; i < stackEvents.length; i++) {
                const event = stackEvents[i];

                // Assuming StackEvents are in strictly reverse chronological order,
                // stop reading events once we reach one we've seen already.

                if (seen.has(event.EventId))
                    break;

                // Collect new events in an array and mark them as "seen".
                events.push(event);
                seen.set(event.EventId, true);

                // If we reach a user initiated event assume this event is the
                // initiating event the caller intends to monitor.
                if (event.LogicalResourceId === stackName &&
                    event.ResourceType === 'AWS::CloudFormation::Stack' &&
                    event.ResourceStatusReason === 'User Initiated') {
                    break;
                }
            }

            // If we did not find an event on this page we had already seen, paginate.
            if (i === stackEvents.length && data.NextToken) {
                void describeEvents(data.NextToken);
            }

            // We know that the update is complete, whatever we have in the events
            // array represents the last few events to stream.
            else if (complete) {
                for (const ev of events.toReversed()) stream.push(ev);
                stream.push(null);
            }

            // The update is not complete, and there aren't any new events or more
            // pages to scan. DescribeStack in order to check again to see if the
            // update has completed.
            else {
                setTimeout(() => { void describeStack(); }, pollInterval);
                for (const ev of events.toReversed()) stream.push(ev);
                events = [];
            }
        } catch (err) {
            stream.emit('error', err);
        }
    }

    async function describeStack() {
        if (describing) return;
        describing = true;
        try {
            const data = await cfn.send(new DescribeStacksCommand({
                StackName: stackId
            }));
            describing = false;

            const stack = data.Stacks?.[0];
            if (!stack) {
                stream.emit('error', new Error('Could not describe stack: ' + stackName));
                return;
            }

            stackId = stack.StackId ?? stackId;

            if ((stack.StackStatus ?? '').endsWith('COMPLETE')) {
                complete = true;
                void describeEvents();
            } else {
                setTimeout(() => { void describeEvents(); }, pollInterval);
            }
        } catch (err) {
            stream.emit('error', err);
        }
    }

    return stream;
}
