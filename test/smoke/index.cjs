const vscode = require('vscode');

exports.run = async function run() {
  const extension = vscode.extensions.getExtension('wispw.ocga');
  if (!extension) {
    throw new Error('OCGA extension not found in the extension host');
  }

  await extension.activate();
  const commands = await vscode.commands.getCommands(true);
  for (const command of ['ocga.manage', 'ocga.updateModels']) {
    if (!commands.includes(command)) {
      throw new Error(`Missing command: ${command}`);
    }
  }

  const models = await vscode.lm.selectChatModels({ vendor: 'ocga' });

  // The command is also the target of the bottom-left status bar entry.
  await vscode.commands.executeCommand('ocga.manage');
  await vscode.commands.executeCommand('ocga.manage');

  console.log(
    'OCGA_SMOKE_OK',
    JSON.stringify({
      id: extension.id,
      version: extension.packageJSON.version,
      isActive: extension.isActive,
      modelCount: models.length,
    }),
  );
};
