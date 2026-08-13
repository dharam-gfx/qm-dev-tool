# QM Dev Tool

QM Dev Tool is a VS Code extension that combines four workflows in one sidebar:

1. Run builds for multiple local project paths
2. Generate Jira-ready descriptions from your current branch changes
3. Run AI code review for current branch vs master
4. Run common Git and branch merge actions in a visible VS Code terminal

This README is the content shown on the extension details page in VS Code and Marketplace.

## Screenshots

### Build tab

![Build tab](https://raw.githubusercontent.com/dharam-gfx/qm-dev-tool/refs/heads/main/screenshots/build-tab.png)

### Jira tab

![Jira tab](https://raw.githubusercontent.com/dharam-gfx/qm-dev-tool/refs/heads/main/screenshots/jira-tab.png)

### Review tab

![Review tab](https://raw.githubusercontent.com/dharam-gfx/qm-dev-tool/refs/heads/main/screenshots/review-tab.png)

### Git tab

![Git tab](https://raw.githubusercontent.com/dharam-gfx/qm-dev-tool/refs/heads/main/screenshots/git-tab.png)

## Features

### Build Tab

1. Add multiple project paths
2. Select a project folder with the folder picker
3. Set custom build command and delay per project
4. Run all projects or run a single row
5. Rename project cards with the pencil button or double-click on the project label
6. Full project names wrap in the project header instead of being hidden
7. Choose where builds run:
	- **CMD window** is the default and opens each build outside VS Code
	- **VS Code terminal** runs builds in visible integrated terminals
8. Run All Paths starts terminal-mode builds in parallel, with one terminal per project

### Jira Tab

1. Connect Jira using site URL, email, and API token
2. Paste Jira card link (required)
3. Add extra context (optional)
4. Generate Jira-friendly output and copy it

### Review Tab

1. Runs AI review against current branch diff
2. Highlights risks, regressions, and implementation gaps
3. Includes quick checklist style output for easy follow-up

### Git Tab

All Git commands run in a visible integrated terminal named `QM Dev Tool Git`, opened at the first workspace folder.

#### Common Git actions

1. **Git add** runs `git add -A`
2. **Unstage** runs `git restore --staged .`
3. **Discard all** runs `git reset --hard HEAD` after confirmation
4. **Status** runs `git status --short --branch`
5. **Git pull** runs `git pull`
6. **Git commit** runs `git commit -m "your message"`
7. **Git push** runs `git push`

#### Revert commit

Enter a commit ID and branch name, then click **Revert**. The extension runs:

```text
git checkout <branch-name>
git pull
git revert <commit-id>
```

Git creates a new revert commit automatically. The extension returns to the original branch after a successful revert, but does not push the result. If a conflict occurs, it leaves the terminal on the requested branch for manual resolution.

#### Branch merge actions

The default branch names are:

| Environment | Branch |
| --- | --- |
| Dev | `develop` |
| Stage | `stage` |
| UAT | `UAT` |
| Master | `master` |

Branch names can be changed and saved in the Git tab.

When merging the current branch into Dev, Stage, or UAT, the extension runs:

```text
git checkout <target-branch>
git pull
git merge <current-branch>
```

If the merge succeeds, it returns to the original branch. If there is a conflict, it remains on the target branch so the developer can resolve it manually. The extension does not automatically commit or push merge results.

The **Merge Master to current** action updates the configured master branch, returns to the original branch, and merges master into it. Commit and push remain manual.

## AI Model Usage (No API Key)

QM Dev Tool uses VS Code chat models through your signed-in Copilot account.

1. No direct OpenAI/Anthropic API key is required in this extension
2. You must be signed in to GitHub Copilot in VS Code
3. Model availability depends on your Copilot plan and organization policy

## Requirements

1. VS Code 1.100.0 or newer
2. GitHub Copilot Chat access for AI features
3. Git installed and available in PATH
4. For Jira integration: Jira Cloud site, email, and API token

## Install

### From VSIX

1. Build package:

	npm run package:vsix

2. In VS Code open Extensions view
3. Use Install from VSIX and select generated .vsix file

The package command creates a file such as `qm-dev-tool-extension-0.0.9.vsix` in the workspace root.

### From Marketplace

1. Open Extensions in VS Code
2. Search for QM Dev Tool
3. Open the extension details page
4. This README will be visible there

## Local Development

1. Install deps:

	npm install

2. Build extension:

	npm run build:extension

3. Press F5 and choose Run QM Dev Tool Extension
4. In Extension Development Host, open QM Dev Tool from Activity Bar

## Package and Publish

1. Update the version in `package.json`
2. Install dependencies if needed:

	`npm install`

3. Build and validate the extension:

	`npm run build:extension`

4. Create a local VSIX package:

	`npm run package:vsix`

5. Login with the publisher:

	npx vsce login <publisher>

6. Publish:

	npm run publish:vsix

Before publishing, test the generated VSIX in a clean Extension Development Host or another VS Code profile. Confirm that the Build, Jira, Review, and Git tabs load correctly and that Git actions run in the intended workspace.

## Known Notes

1. Jira link is required before Generate is enabled
2. Build paths must exist on your machine
3. Branch comparison, review, and Git actions use the first folder in the open VS Code workspace
4. Git actions require Git to be installed and available in PATH
5. Git merge actions require a clean enough working tree for checkout and pull; resolve conflicts manually when they occur
6. **Discard all** removes tracked local changes and cannot be undone through the extension
7. Revert and merge conflicts must be resolved manually in the visible Git terminal
8. Build terminal mode creates separate visible terminals so Run All Paths can execute projects in parallel
