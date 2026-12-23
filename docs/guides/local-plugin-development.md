# Local Extension Development

Build and try an extension in a local profile. The manifest, HostApi and tool
contracts are in the [Extension Development Guide](./plugin-development.md).
Use a [local marketplace](./local-marketplace-testing.md) to exercise installing,
updating and release artifact pinning.

## Run A Linked Build

1. Build the extension into a folder that contains `plugin.json` and its
   executable output.
2. Open Plugins in Settings and choose **Link folder**. Immediate entries
   under the profile's `.agents/plugins` directory are discovered as well.
   Use **Trust local customizations** to admit a project's
   `.agents/plugins` directory within that workspace.
3. Choose **Reload local content** and **Use local build**. Review the exact
   entry or process definition, folder, scope, declared authority and
   captured artifact fingerprint.
4. Edit or rebuild in the checkout and reload. Text contributions publish
   when the conversation is idle. Changed executable bytes require a fresh
   decision before they can run.

When an installed extension shares the ID, **Use local build** switches the
active runtime. **Stop using local build** restores the installed version.
Linked builds have their own data and configuration identity. Unlinking
withdraws the local generation and keeps the checkout.

JavaScript entry children follow the existing extension-start checks. Native
process builds require an admitted holder on a supported platform and execute
from the sealed generation. Windows process-kind builds are unavailable.
See [linked capture and activation](../architecture/plugin-deployment-model.md#linked-build-capture).

## How Hooks And Servers Start

**Extension confinement** in Settings > Permissions decides how the programs of
approved hooks and stdio MCP servers start. It is off by default and separate from the
shell sandbox. The approval dialog says which row applies at that moment. The setting is
read when Ave starts.

| State | An approved hook or stdio server |
|---|---|
| Off | Starts on the host with your permissions, with no further question |
| On, macOS or Linux, container ready | Runs in the container |
| On, Windows, container ready | Runs in the container. A program that the container does not accept, for example some programs installed outside Ave, is refused. For a hook, an installed Ave can ask to run it once without isolation while someone is at the desktop. A server is ordinarily just refused, because approval and reload start it outside a chat turn. A development build asks for neither |
| On, no container available | Ave asks before it starts without isolation. With nobody present it does not start |
| Isolation check running or failed | Refused |

When extension confinement is turned off, parts that were approved while it was on run
without it after a restart. Ave does not ask again. A server with its own confinement
setting keeps that setting.

A hook or server with a web address starts no program. Ave only connects to the address.

## Packaged Profiles

The linked loop works from a packaged profile. Older development install
records remain readable and can be removed with the normal uninstall action.
Packaged boot ignores and scrubs old development launcher flags.

## Related

- [Extension Development Guide](./plugin-development.md)
- [Extension Version Quick Reference](./plugin-version-quickref.md)
- [Testing A Marketplace Locally](./local-marketplace-testing.md)
- [Publishing To A Git Marketplace](./marketplace-publishing.md)
- [Extension Deployment Model](../architecture/plugin-deployment-model.md)
- [Windows setup](./windows-setup.md)
