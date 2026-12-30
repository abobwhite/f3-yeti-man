export function slackCommand(environment = process.env): '/yeti' | '/yeti-dev' {
  const command = environment.SLACK_COMMAND || '/yeti';
  if (command !== '/yeti' && command !== '/yeti-dev')
    throw new Error('SLACK_COMMAND must be /yeti or /yeti-dev.');
  if (command === '/yeti-dev' && environment.DEPLOYMENT_ENVIRONMENT)
    throw new Error('/yeti-dev is for local development only.');
  return command;
}

/** Render shared guidance for the command registered by this instance. */
export function localizeSlackCommand(text: string, command = slackCommand()): string {
  return text.replace(/\/yeti(?![\w-])/g, command);
}
