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
