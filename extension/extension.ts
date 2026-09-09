import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as https from 'node:https';
import * as path from 'node:path';
import * as vscode from 'vscode';

interface BuildConfigInput {
    id: string;
    displayName?: string;
    projectPath: string;
    buildCommand: string;
    timeDelay: number;
}

interface PromptSettings {
    jiraSystemInstruction: string;
    jiraPromptTemplate: string;
    reviewSystemInstruction: string;
    reviewPromptTemplate: string;
}

interface GitBranchSettings {
    dev: string;
    stage: string;
    uat: string;
    master: string;
}

interface JiraConfigInput {
    siteUrl: string;
    email: string;
    token?: string;
}

interface JiraConfigState {
    siteUrl: string;
    email: string;
    hasToken: boolean;
}

interface BranchDiffResult {
    branch: string;
    nameStatus: string;
    diff: string;
    error?: string;
}

interface PromptRunResult {
    text: string;
    modelLabel: string;
}

interface BridgeRequest {
    type: 'bridgeRequest';
    requestId: string;
    method: 'getState' | 'saveBuildConfigs' | 'savePromptSettings' | 'saveJiraConfig' | 'connectJira' | 'copyToClipboard' | 'selectProjectPath' | 'runBuilds' | 'runBuildRow' | 'generateJira' | 'reviewChanges' | 'runGitAction' | 'saveGitBranchSettings' | 'revertGitCommit' | 'createGitBranch' | 'switchGitBranch';
    payload: Record<string, unknown>;
}

const VIEW_CONTAINER_ID = 'qmDevToolSidebar';
const VIEW_ID = 'qmDevToolSidebarView';

const DEFAULT_GIT_BRANCH_SETTINGS: GitBranchSettings = {
    dev: 'develop',
    stage: 'stage',
    uat: 'UAT',
    master: 'master'
};

const DEFAULT_PROMPTS: PromptSettings = {
    jiraSystemInstruction:
        'You are an expert technical documentation assistant inside QM Dev Tool. Analyze local git diffs and user Jira context to generate structured implementation and impact analysis.',
    jiraPromptTemplate: `Here is the card/ticket description for context:
<INSERT_JIRA_CARD_CONTEXT>

I need Technical Implementation and Impact Analysis for the following branches compared to master:
<INSERT_BRANCHES>

Use git outputs provided below to analyze only these branches.

<INSERT_GIT_DIFF_OUTPUT>

For each branch provide:

Technical Implementation - list every changed file, what changed, and why.
Impact Analysis - runtime impact, affected themes/inventory, URL params, dependencies, flags, breaking changes, fixes.`,
    reviewSystemInstruction:
        'You are a Lead/Senior Engineer reviewing user changes. Explain the result in simple, clear English. Prioritize correctness, requirement coverage, regressions, and concrete runtime impact. Report only verified issues caused by or affected by the current changes. Treat supplied full-file contents as authoritative and never infer that a symbol is missing merely because its import or declaration is absent from the diff.',
    reviewPromptTemplate: `Act as a Lead/Senior Engineer and review ONLY the code changes I made.

The review context contains complete current contents for readable changed files, file-read diagnostics, and the focused diff. First understand the project patterns and conventions visible in that context.

Check for:
- Bugs and incorrect logic
- Null / undefined / missing data
- Empty values and invalid inputs
- Duplicate data, requests, events, or logic
- Edge cases and boundaries
- Async/API issues and error handling
- State management problems
- Type-safety issues
- Security issues
- Performance problems
- Memory leaks / cleanup issues
- Regressions
- Unnecessary complexity

Prioritize findings that can change behavior, violate an explicit requirement, break compatibility, or cause a concrete maintenance risk. Do not turn informational observations, harmless redundancy, subjective style preferences, or speculative concerns into numbered issues unless the supplied context proves a project rule or real impact.

Diff context:
<INSERT_GIT_DIFF_OUTPUT>

For each issue provide:
1. Severity and file location
2. Problem in one or two plain sentences
3. Short exact code quote as evidence
4. Clear recommended fix

Then provide:
- Verdict: APPROVE / APPROVE WITH COMMENTS / REQUEST CHANGES
- Up to 3 next steps
- A short "Done well" note

Only include Missing Input when unavailable information blocks a useful conclusion.`
};

const REVIEW_GROUNDING_RULES = `REVIEW EVIDENCE CONTRACT:
- The supplied context is your only source of repository facts. Do not claim to have file-reading or search tools.
- Every numbered issue must quote exact evidence from the supplied full-file contents or diff. Delete any issue that cannot be supported by quoted evidence.
- Before claiming that an import, declaration, constant, type, helper, or return value is missing, search the supplied complete contents of that file. Absence from a diff hunk is not evidence of absence from the file.
- An absence claim is valid only when the context marks the relevant file as READ_OK and its complete current contents do not contain the required symbol.
- If required evidence is unavailable, list the file or dependency under MISSING INPUT with the reason. Do not report the concern as a numbered issue and do not guess.
- CRITICAL and HIGH severities require a verified failure path and concrete impact; uncertainty must not increase severity.
- LOW severity still requires a concrete defect or a proven project-rule violation. Keep optional cleanup and informational observations out of the numbered issue list.
- Do not claim rendered whitespace, reactivity problems, missing exports, framework behavior, or data semantics without evidence in the supplied context.
- Review only behavior introduced by or affected by the diff. Do not report unrelated pre-existing code.
- If there are no verified issues, say so clearly and do not manufacture findings.

RESPONSE STYLE:
- Start with one plain-language sentence summarizing whether the change looks safe.
- Use short headings, short bullets, and simple words. Avoid dense paragraphs and reviewer jargon.
- Explain technical terms only when needed. State the user-visible or runtime impact directly.
- Keep each issue concise. Do not repeat the same evidence or concern in multiple sections.
- Show only sections that contain useful information. Omit empty Missing Input, Questions, and priority sections.
- List at most 3 next steps, ordered by importance.
- Do not include tool-failure disclosures, internal reasoning, or long descriptions of the review process.`;

const DEFAULT_CONFIGS: BuildConfigInput[] = [
    {
        id: 'cfg-1',
        displayName: 'Project 1',
        projectPath: 'C:\\',
        buildCommand: 'npm run build',
        timeDelay: 0
    }
];

const QUICK_CHECKLIST_BLOCK = [
    '### Quick Checklist',
    '',
    '- Jira description completed with Acceptance Criteria, Technical Implementation, and Impact Analysis.',
    '- Lead/Reviewer approved the description.',
    '- Development completed based on the approved description.',
    '- Local/dev testing screenshots attached.',
    '- PR created, reviewed, and approved.',
    '- Peer testing completed on Staging with screenshots attached.',
    '- PM confirmed readiness for production deployment.',
    '- Lead tagged for final deployment handover.'
].join( '\n' );

export function activate( context: vscode.ExtensionContext ) {
    const provider = new QmDevToolWebviewProvider( context );
    const openSidebarCommand = vscode.commands.registerCommand( 'qmDevTool.openSidebar', async () => {
        await vscode.commands.executeCommand( `${VIEW_CONTAINER_ID}.focus` );
    } );

    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider( VIEW_ID, provider, {
            webviewOptions: { retainContextWhenHidden: true }
        } ),
        openSidebarCommand
    );
}

export function deactivate() {
    // no-op
}

class QmDevToolWebviewProvider implements vscode.WebviewViewProvider {
    private view?: vscode.WebviewView;
    private gitTerminal?: vscode.Terminal;
    private gitTerminalRoot?: string;
    private buildTerminal?: vscode.Terminal;
    private buildTerminalRoot?: string;

    constructor( private readonly context: vscode.ExtensionContext ) { }

    resolveWebviewView( webviewView: vscode.WebviewView ): void {
        this.view = webviewView;

        webviewView.webview.options = {
            enableScripts: true
        };

        webviewView.webview.html = this.getWebviewHtml( webviewView.webview );

        webviewView.webview.onDidReceiveMessage( async ( message: BridgeRequest ) => {
            if ( message?.type !== 'bridgeRequest' ) return;

            try {
                switch ( message.method ) {
                    case 'getState': {
                        const data = {
                            buildConfigs: this.getBuildConfigs(),
                            promptSettings: this.getPromptSettings(),
                            jiraConfig: await this.getJiraConfigState(),
                            gitBranchSettings: this.getGitBranchSettings()
                        };
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'saveBuildConfigs': {
                        const configs = Array.isArray( message.payload.configs )
                            ? ( message.payload.configs as BuildConfigInput[] )
                            : [];
                        await this.context.globalState.update( 'qmBuildConfigs', configs );
                        this.reply( message.requestId, true, { saved: true } );
                        break;
                    }
                    case 'savePromptSettings': {
                        const settings = message.payload.settings as PromptSettings;
                        await this.context.globalState.update( 'qmPromptSettings', settings );
                        this.reply( message.requestId, true, { saved: true } );
                        break;
                    }
                    case 'saveJiraConfig': {
                        const config = ( message.payload.config || {} ) as JiraConfigInput;
                        await this.saveJiraConfig( config );
                        this.reply( message.requestId, true, { saved: true } );
                        break;
                    }
                    case 'connectJira': {
                        const cardLink = this.readString( message.payload.cardLink, '' );
                        const data = await this.connectJiraInteractive( cardLink );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'copyToClipboard': {
                        const text = this.readString( message.payload.text, '' );
                        if ( !text.trim() ) {
                            throw new Error( 'Nothing to copy.' );
                        }
                        await vscode.env.clipboard.writeText( text );
                        this.reply( message.requestId, true, { copied: true } );
                        break;
                    }
                    case 'selectProjectPath': {
                        const currentPath = this.readString( message.payload.currentPath, '' );
                        const selected = await vscode.window.showOpenDialog( {
                            canSelectFiles: false,
                            canSelectFolders: true,
                            canSelectMany: false,
                            defaultUri: currentPath ? vscode.Uri.file( currentPath ) : undefined,
                            openLabel: 'Select Project Folder'
                        } );
                        this.reply( message.requestId, true, { path: selected?.[0]?.fsPath || '' } );
                        break;
                    }
                    case 'saveGitBranchSettings': {
                        const settings = this.normalizeGitBranchSettings( message.payload.settings );
                        await this.context.globalState.update( 'qmGitBranchSettings', settings );
                        this.reply( message.requestId, true, { saved: true, settings } );
                        break;
                    }
                    case 'runGitAction': {
                        const action = this.readString( message.payload.action, '' );
                        const commitMessage = this.readString( message.payload.commitMessage, '' );
                        const target = this.readString( message.payload.target, '' );
                        const data = await this.runGitAction( action, commitMessage, target );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'revertGitCommit': {
                        const commitId = this.readString( message.payload.commitId, '' );
                        const branchName = this.readString( message.payload.branchName, '' );
                        const data = await this.revertGitCommit( commitId, branchName );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'createGitBranch': {
                        const branchName = this.readString( message.payload.branchName, '' );
                        const source = this.readString( message.payload.source, 'current' );
                        const data = await this.createGitBranch( branchName, source );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'switchGitBranch': {
                        const branchName = this.readString( message.payload.branchName, '' );
                        const data = await this.switchGitBranch( branchName );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'runBuilds': {
                        const configs = Array.isArray( message.payload.configs )
                            ? ( message.payload.configs as BuildConfigInput[] )
                            : [];
                        const mode = this.readString( message.payload.mode, 'cmd' );
                        const data = await this.runBuilds( configs, mode );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'runBuildRow': {
                        const cfg = ( message.payload.config || {} ) as BuildConfigInput;
                        const row = Number.isFinite( message.payload.row as number ) ? ( message.payload.row as number ) : 1;
                        const mode = this.readString( message.payload.mode, 'cmd' );
                        const data = await this.runBuildRow( cfg, row, mode );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'generateJira': {
                        const cardContext = this.readString( message.payload.cardContext, '' );
                        const branchesInput = this.readString( message.payload.branches, 'HEAD' );
                        const cardLink = this.readString( message.payload.cardLink, '' );
                        const data = await this.generateJira( cardContext, branchesInput, cardLink );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'reviewChanges': {
                        const mode = this.readString( message.payload.mode, 'logic' );
                        const cardLink = this.readString( message.payload.cardLink, '' );
                        const data = await this.reviewChanges( mode, cardLink );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    default:
                        this.reply( message.requestId, false, undefined, 'Unsupported method.' );
                }
            } catch ( error: any ) {
                this.reply( message.requestId, false, undefined, error.message || 'Unknown error' );
            }
        } );
    }

    private reply( requestId: string, ok: boolean, data?: unknown, error?: string ): void {
        this.view?.webview.postMessage( { type: 'bridgeResponse', requestId, ok, data, error } );
    }

    private getBuildConfigs(): BuildConfigInput[] {
        return this.context.globalState.get<BuildConfigInput[]>( 'qmBuildConfigs', DEFAULT_CONFIGS );
    }

    private getPromptSettings(): PromptSettings {
        return this.context.globalState.get<PromptSettings>( 'qmPromptSettings', DEFAULT_PROMPTS );
    }

    private getGitBranchSettings(): GitBranchSettings {
        return this.normalizeGitBranchSettings( this.context.globalState.get<Partial<GitBranchSettings>>( 'qmGitBranchSettings', DEFAULT_GIT_BRANCH_SETTINGS ) );
    }

    private normalizeGitBranchSettings( value: unknown ): GitBranchSettings {
        const input = ( value || {} ) as Partial<GitBranchSettings>;
        return {
            dev: this.normalizeBranchName( input.dev, DEFAULT_GIT_BRANCH_SETTINGS.dev ),
            stage: this.normalizeBranchName( input.stage, DEFAULT_GIT_BRANCH_SETTINGS.stage ),
            uat: this.normalizeBranchName( input.uat, DEFAULT_GIT_BRANCH_SETTINGS.uat ),
            master: this.normalizeBranchName( input.master, DEFAULT_GIT_BRANCH_SETTINGS.master )
        };
    }

    private normalizeBranchName( value: unknown, fallback: string ): string {
        const name = this.readString( value, '' ).trim();
        if ( !name || !/^[A-Za-z0-9._/-]+$/.test( name ) || name.startsWith( '/' ) || name.endsWith( '/' ) ) {
            return fallback;
        }
        return name;
    }

    private quoteGitArgument( value: string ): string {
        return `"${value.replaceAll( '"', '\\"' )}"`;
    }

    private quotePowerShellArgument( value: string ): string {
        return `'${value.replaceAll( "'", "''" )}'`;
    }

    private getGitTerminal( workspaceRoot: string ): vscode.Terminal {
        if ( this.gitTerminal && this.gitTerminalRoot !== workspaceRoot ) {
            this.gitTerminal.dispose();
            this.gitTerminal = undefined;
        }
        if ( !this.gitTerminal || this.gitTerminal.exitStatus !== undefined ) {
            this.gitTerminal = vscode.window.createTerminal( {
                name: 'QM Dev Tool Git',
                cwd: vscode.Uri.file( workspaceRoot ),
                shellPath: process.platform === 'win32' ? 'powershell.exe' : undefined
            } );
            this.gitTerminalRoot = workspaceRoot;
        }
        this.gitTerminal.show( true );
        return this.gitTerminal;
    }

    private async runGitAction( action: string, commitMessage: string, target: string ): Promise<{ message: string }> {
        const workspaceRoot = this.getWorkspaceRoot();
        const terminal = this.getGitTerminal( workspaceRoot );

        if ( action === 'add' ) {
            terminal.sendText( 'git add -A', true );
            return { message: 'Git add command sent to the integrated terminal.' };
        }
        if ( action === 'discardStaged' ) {
            terminal.sendText( 'git restore --staged .', true );
            return { message: 'Unstage command sent to the integrated terminal.' };
        }
        if ( action === 'discardAll' ) {
            terminal.sendText( 'git reset --hard HEAD', true );
            return { message: 'Discard all command sent to the integrated terminal.' };
        }
        if ( action === 'status' ) {
            terminal.sendText( 'git status --short --branch', true );
            return { message: 'Git status command sent to the integrated terminal.' };
        }
        if ( action === 'mergeAbort' ) {
            terminal.sendText( 'git merge --abort', true );
            return { message: 'Merge abort command sent to the integrated terminal.' };
        }
        if ( action === 'pull' ) {
            terminal.sendText( 'git pull', true );
            return { message: 'Git pull command sent to the integrated terminal.' };
        }
        if ( action === 'commit' ) {
            const message = commitMessage.trim();
            if ( !message ) throw new Error( 'Enter a commit message first.' );
            terminal.sendText( `git commit -m ${this.quotePowerShellArgument( message )}`, true );
            return { message: 'Git commit command sent to the integrated terminal.' };
        }
        if ( action === 'push' ) {
            terminal.sendText( 'git push', true );
            return { message: 'Git push command sent to the integrated terminal.' };
        }
        if ( action === 'merge' ) {
            const settings = this.getGitBranchSettings();
            const branchTarget = this.normalizeBranchName( target, '' );
            const mergeTargets = [settings.dev, settings.stage, settings.uat];
            if ( !branchTarget || !mergeTargets.includes( branchTarget ) ) {
                throw new Error( 'Choose the configured Dev, Stage, or UAT branch.' );
            }
            const targetArg = this.quotePowerShellArgument( branchTarget );
            terminal.sendText( `$currentBranch = (git branch --show-current).Trim(); if ($currentBranch -eq ${targetArg}) { throw 'Current branch is already the target branch.' }; git checkout ${targetArg}; if ($LASTEXITCODE -ne 0) { throw 'Could not switch to the target branch.' }; git pull; if ($LASTEXITCODE -ne 0) { throw 'Git pull failed. You are still on the target branch.' }; git merge --no-commit --no-ff $currentBranch; if ($LASTEXITCODE -eq 0) { git merge --abort; git checkout $currentBranch; Write-Host "No conflicts found. Ask your lead to approve and merge." } else { Write-Host "Merge conflicts found. Get approval from your lead, resolve them manually, and push." }`, true );
            return { message: 'The merge check is running in the integrated terminal.' };
        }

        if ( action === 'mergeMaster' ) {
            const masterBranch = this.getGitBranchSettings().master;
            const masterArg = this.quotePowerShellArgument( masterBranch );
            terminal.sendText( `$currentBranch = (git branch --show-current).Trim(); if ($currentBranch -eq ${masterArg}) { throw 'Current branch is already the master branch.' }; git checkout ${masterArg}; if ($LASTEXITCODE -ne 0) { throw 'Could not switch to master.' }; git pull; if ($LASTEXITCODE -ne 0) { throw 'Master pull failed. You are still on master.' }; git checkout $currentBranch; if ($LASTEXITCODE -ne 0) { throw 'Could not return to the current branch.' }; git merge --no-commit --no-ff ${masterArg}; if ($LASTEXITCODE -eq 0) { git merge --abort; Write-Host "No conflicts found. Ask your lead to approve and merge." } else { git merge --abort; Write-Host "Merge conflicts found. Resolve them before asking your lead to approve and merge." }`, true );
            return { message: 'Checked the master merge without committing or pushing. Ask your lead to approve and merge when no conflicts are found.' };
        }

        throw new Error( 'Unsupported Git action.' );
    }

    private async createGitBranch( branchName: string, source: string ): Promise<{ message: string }> {
        const newBranch = this.normalizeBranchName( branchName, '' );
        if ( !newBranch ) {
            throw new Error( 'Enter a valid branch name (letters, numbers, dot, dash, underscore, slash).' );
        }

        const workspaceRoot = this.getWorkspaceRoot();
        const terminal = this.getGitTerminal( workspaceRoot );
        const branchArg = this.quotePowerShellArgument( newBranch );

        if ( source === 'master' ) {
            const masterBranch = this.getGitBranchSettings().master;
            const masterArg = this.quotePowerShellArgument( masterBranch );
            terminal.sendText( `git checkout ${masterArg}; if ($LASTEXITCODE -ne 0) { throw 'Could not switch to master. Commit or stash your changes first.' }; git pull; if ($LASTEXITCODE -ne 0) { throw 'Master pull failed. You are still on master.' }; git checkout -b ${branchArg}; if ($LASTEXITCODE -eq 0) { Write-Host "Created ${newBranch} from ${masterBranch}." } else { Write-Host "Could not create ${newBranch}. It may already exist." }`, true );
            return { message: `Creating ${newBranch} from ${masterBranch} after pulling the latest changes.` };
        }

        terminal.sendText( `$currentBranch = (git branch --show-current).Trim(); if (-not $currentBranch) { throw 'Could not determine the current branch.' }; git pull; if ($LASTEXITCODE -ne 0) { throw 'Git pull failed. Branch was not created.' }; git checkout -b ${branchArg}; if ($LASTEXITCODE -eq 0) { Write-Host "Created ${newBranch} from $currentBranch." } else { Write-Host "Could not create ${newBranch}. It may already exist." }`, true );
        return { message: `Creating ${newBranch} from the current branch after pulling the latest changes.` };
    }

    private async switchGitBranch( branchName: string ): Promise<{ message: string }> {
        const target = this.normalizeBranchName( branchName, '' );
        if ( !target ) {
            throw new Error( 'Enter a valid branch name (letters, numbers, dot, dash, underscore, slash).' );
        }

        const workspaceRoot = this.getWorkspaceRoot();
        const terminal = this.getGitTerminal( workspaceRoot );
        const branchArg = this.quotePowerShellArgument( target );

        terminal.sendText( `git show-ref --verify --quiet "refs/heads/${target}"; if ($LASTEXITCODE -eq 0) { git checkout ${branchArg}; if ($LASTEXITCODE -eq 0) { Write-Host "Switched to ${target}." } else { Write-Host "Could not switch to ${target}. Commit or stash your changes first." } } else { git fetch origin ${branchArg} --quiet 2>$null; git show-ref --verify --quiet "refs/remotes/origin/${target}"; if ($LASTEXITCODE -eq 0) { git checkout ${branchArg}; if ($LASTEXITCODE -eq 0) { Write-Host "Switched to ${target} (tracking origin/${target})." } else { Write-Host "Could not switch to ${target}. Commit or stash your changes first." } } else { Write-Host "Unable to find branch '${target}'." } }`, true );
        return { message: `Checking for ${target} and switching in the integrated terminal.` };
    }

    private async revertGitCommit( commitId: string, branchName: string ): Promise<{ message: string }> {
        const normalizedCommitId = commitId.trim();
        if ( !/^[0-9a-f]{7,40}$/i.test( normalizedCommitId ) ) {
            throw new Error( 'Enter a valid commit ID using 7 to 40 hexadecimal characters.' );
        }

        const targetBranch = this.normalizeBranchName( branchName, '' );
        if ( !targetBranch ) throw new Error( 'Enter a valid branch name.' );

        const workspaceRoot = this.getWorkspaceRoot();
        const terminal = this.getGitTerminal( workspaceRoot );
        const commitArg = this.quotePowerShellArgument( normalizedCommitId );
        const branchArg = this.quotePowerShellArgument( targetBranch );

        terminal.sendText( `$currentBranch = (git branch --show-current).Trim(); if (-not $currentBranch) { throw 'Could not determine the current branch.' }; git checkout ${branchArg}; if ($LASTEXITCODE -ne 0) { throw 'Could not switch to the requested branch.' }; git pull; if ($LASTEXITCODE -ne 0) { throw 'Git pull failed. You are still on the requested branch.' }; git revert ${commitArg}; if ($LASTEXITCODE -eq 0) { git checkout $currentBranch; Write-Host "Revert completed on ${targetBranch}. Returned to $currentBranch. Push manually when ready." } else { Write-Host "Revert conflict detected on ${targetBranch}. Resolve it manually. The terminal remains on the requested branch." }`, true );
        return { message: 'Checkout, pull, and revert commands sent to the integrated terminal. Push remains manual; conflicts stay on the requested branch.' };
    }

    private async getJiraConfigState(): Promise<JiraConfigState> {
        const siteUrl = this.context.globalState.get<string>( 'qmJiraSiteUrl', '' );
        const email = this.context.globalState.get<string>( 'qmJiraEmail', '' );
        const token = await this.context.secrets.get( 'qmJiraApiToken' );
        return { siteUrl, email, hasToken: Boolean( token ) };
    }

    private async saveJiraConfig( config: JiraConfigInput ): Promise<void> {
        const siteUrl = this.normalizeSiteUrl( config.siteUrl || '' );
        const email = this.normalizeJiraEmail( config.email || '' );
        await this.context.globalState.update( 'qmJiraSiteUrl', siteUrl );
        await this.context.globalState.update( 'qmJiraEmail', email );

        // Empty token means "leave existing token unchanged".
        if ( typeof config.token === 'string' && config.token.trim() ) {
            await this.context.secrets.store( 'qmJiraApiToken', config.token.trim() );
        }
    }

    private async connectJiraInteractive( cardLink: string ): Promise<JiraConfigState> {
        const previous = await this.getJiraConfigState();
        const detectedSite = this.tryExtractSiteFromCardLink( cardLink );
        const defaultSite = detectedSite || previous.siteUrl || '';

        const siteUrlInput = await vscode.window.showInputBox( {
            title: 'Connect Jira',
            prompt: 'Enter Jira site URL (example: https://your-domain.atlassian.net)',
            value: defaultSite,
            ignoreFocusOut: true
        } );
        if ( siteUrlInput === undefined ) {
            throw new Error( 'Jira connection cancelled.' );
        }

        const siteUrl = this.normalizeSiteUrl( siteUrlInput );
        if ( !siteUrl ) {
            throw new Error( 'Jira site URL is required.' );
        }

        const tokenHelp = await vscode.window.showInformationMessage(
            'Need a Jira API token? Open Atlassian token page.',
            'Open Token Page',
            'Skip'
        );
        if ( tokenHelp === 'Open Token Page' ) {
            await vscode.env.openExternal( vscode.Uri.parse( 'https://id.atlassian.com/manage-profile/security/api-tokens' ) );
        }

        const emailInput = await vscode.window.showInputBox( {
            title: 'Connect Jira',
            prompt: 'Enter Jira account email',
            value: previous.email || '',
            ignoreFocusOut: true
        } );
        if ( emailInput === undefined ) {
            throw new Error( 'Jira connection cancelled.' );
        }

        const normalizedEmail = this.normalizeJiraEmail( emailInput );
        if ( !normalizedEmail ) {
            throw new Error( 'Enter a valid Jira account email.' );
        }

        const tokenInput = await vscode.window.showInputBox( {
            title: 'Connect Jira',
            prompt: previous.hasToken
                ? 'Enter new Jira API token (leave blank to keep existing token)'
                : 'Enter Jira API token',
            password: true,
            ignoreFocusOut: true
        } );
        if ( tokenInput === undefined ) {
            throw new Error( 'Jira connection cancelled.' );
        }

        const existingToken = ( await this.context.secrets.get( 'qmJiraApiToken' ) ) || '';
        const effectiveToken = tokenInput.trim() || existingToken;
        if ( !effectiveToken ) {
            throw new Error( 'Jira API token is required for first-time connection.' );
        }

        await this.verifyJiraCredentials( siteUrl, normalizedEmail, effectiveToken );

        await this.saveJiraConfig( {
            siteUrl,
            email: normalizedEmail,
            token: tokenInput
        } );

        return this.getJiraConfigState();
    }

    private getWebviewHtml( webview: vscode.Webview ): string {
        const nonce = this.makeNonce();
        const csp = [
            "default-src 'none'",
            `style-src ${webview.cspSource} 'unsafe-inline'`,
            `script-src 'nonce-${nonce}'`
        ].join( '; ' );
        const htmlPath = path.join( this.context.extensionPath, 'extension', 'webview', 'index.html' );
        let html = fs.readFileSync( htmlPath, 'utf8' );
        html = html.replace( '__CSP__', csp ).replace( '__NONCE__', nonce );
        return html;
    }

    private runCommand( command: string, cwd = process.cwd() ): Promise<string> {
        return new Promise( ( resolve, reject ) => {
            cp.exec( command, { cwd, maxBuffer: 10 * 1024 * 1024 }, ( error, stdout, stderr ) => {
                if ( error ) {
                    reject( new Error( stderr || error.message ) );
                    return;
                }
                resolve( stdout );
            } );
        } );
    }

    private runGitCommand( args: string[], cwd: string ): Promise<string> {
        return new Promise( ( resolve, reject ) => {
            cp.execFile( 'git', args, { cwd, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }, ( error, stdout, stderr ) => {
                if ( error ) {
                    reject( new Error( stderr || error.message ) );
                    return;
                }
                resolve( stdout );
            } );
        } );
    }

    private getWorkspaceRoot(): string {
        const folders = vscode.workspace.workspaceFolders;
        if ( !folders || folders.length === 0 ) throw new Error( 'Open a workspace folder first.' );
        return folders[0].uri.fsPath;
    }

    private sanitizeForCmd( input: string ): string {
        return input.replaceAll( '"', '""' ).trim();
    }

    private normalizeProjectPath( input: string ): string {
        const trimmed = input.trim();

        // Handle pasted values like: "Project path D:\repo\app"
        const withoutLabel = trimmed.replace( /^project\s*path\s*[:-]?\s*/i, '' );

        // Strip surrounding quotes if present
        if (
            ( withoutLabel.startsWith( '"' ) && withoutLabel.endsWith( '"' ) ) ||
            ( withoutLabel.startsWith( "'" ) && withoutLabel.endsWith( "'" ) )
        ) {
            return withoutLabel.slice( 1, -1 ).trim();
        }

        return withoutLabel;
    }

    private readString( value: unknown, fallback: string ): string {
        return typeof value === 'string' ? value : fallback;
    }

    private normalizeSiteUrl( siteUrl: string ): string {
        const trimmed = siteUrl.trim();
        if ( !trimmed ) return '';
        return trimmed.replace( /\/+$/, '' );
    }

    private normalizeJiraEmail( input: string ): string {
        const trimmed = ( input || '' ).trim();
        if ( !trimmed ) return '';

        // Accept entries like "Name name@company.com" or "Name <name@company.com>".
        const matches = trimmed.match( /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/ig );
        if ( !matches || matches.length === 0 ) return '';
        return matches[matches.length - 1].toLowerCase();
    }

    private buildJiraHeaders( email: string, token: string ): Record<string, string> {
        const headers: Record<string, string> = { Accept: 'application/json' };
        const auth = Buffer.from( `${email}:${token}` ).toString( 'base64' );
        headers.Authorization = `Basic ${auth}`;
        return headers;
    }

    private async verifyJiraCredentials( siteUrl: string, email: string, token: string ): Promise<void> {
        const headers = this.buildJiraHeaders( email, token );
        const attempts = [
            `${siteUrl}/rest/api/3/myself`,
            `${siteUrl}/rest/api/2/myself`
        ];

        let lastError = '';
        for ( const url of attempts ) {
            try {
                await this.requestJson( url, headers );
                return;
            } catch ( error: any ) {
                lastError = error?.message || 'Unknown Jira auth error.';
            }
        }

        const status = ( lastError.match( /^JIRA_HTTP_(\d+):/ ) || [] )[1] || 'unknown';
        throw new Error(
            `Jira connection failed (${status}). Verify Jira email/token and ensure the token belongs to the same Atlassian account.`
        );
    }

    private extractJiraIssueKey( value: string ): string {
        const fromBrowse = value.match( /\/browse\/([A-Za-z][A-Za-z0-9_]+-\d+)/i );
        if ( fromBrowse?.[1] ) {
            return fromBrowse[1].toUpperCase();
        }

        const match = value.match( /([A-Za-z][A-Za-z0-9_]+-\d+)/ );
        if ( !match ) throw new Error( 'Could not detect Jira issue key in the provided card link.' );
        return match[1].toUpperCase();
    }

    private tryExtractSiteFromCardLink( cardLink: string ): string {
        const input = ( cardLink || '' ).trim();
        if ( !input ) return '';
        try {
            const parsed = new URL( input );
            return this.normalizeSiteUrl( `${parsed.protocol}//${parsed.host}` );
        } catch {
            return '';
        }
    }

    private extractJiraDescriptionText( node: any ): string {
        const chunks: string[] = [];

        const walk = ( current: any ) => {
            if ( !current ) return;
            if ( typeof current === 'string' ) {
                chunks.push( current );
                return;
            }

            if ( typeof current.text === 'string' ) {
                chunks.push( current.text );
            }

            if ( Array.isArray( current.content ) ) {
                for ( const child of current.content ) walk( child );
            }

            if ( current.type === 'paragraph' || current.type === 'heading' ) {
                chunks.push( '\n' );
            }
        };

        walk( node );
        return chunks.join( '' ).replace( /\n{3,}/g, '\n\n' ).trim();
    }

    private requestJson( url: string, headers: Record<string, string> ): Promise<any> {
        return new Promise( ( resolve, reject ) => {
            const req = https.request( url, { method: 'GET', headers }, ( res ) => {
                let body = '';
                res.setEncoding( 'utf8' );
                res.on( 'data', ( chunk ) => {
                    body += chunk;
                } );
                res.on( 'end', () => {
                    const status = res.statusCode || 0;
                    if ( status < 200 || status >= 300 ) {
                        reject( new Error( `JIRA_HTTP_${status}:${body.slice( 0, 500 )}` ) );
                        return;
                    }

                    try {
                        resolve( body ? JSON.parse( body ) : {} );
                    } catch {
                        reject( new Error( 'Failed to parse Jira API response.' ) );
                    }
                } );
            } );

            req.on( 'error', ( error ) => reject( error ) );
            req.end();
        } );
    }

    private async fetchJiraIssue( siteUrl: string, issueKey: string, headers: Record<string, string> ): Promise<any> {
        const attempts = [
            `${siteUrl}/rest/api/3/issue/${encodeURIComponent( issueKey )}?fields=summary,description`,
            `${siteUrl}/rest/api/2/issue/${encodeURIComponent( issueKey )}?fields=summary,description`
        ];

        let lastError = '';
        for ( const url of attempts ) {
            try {
                return await this.requestJson( url, headers );
            } catch ( error: any ) {
                lastError = error?.message || 'Unknown Jira API error.';
            }
        }

        throw new Error( lastError || 'Jira API request failed.' );
    }

    private async fetchJiraCardContext( cardLink: string ): Promise<string> {
        const link = this.readString( cardLink, '' ).trim();
        if ( !link ) return '';

        let parsed: URL;
        try {
            parsed = new URL( link );
        } catch {
            throw new Error( 'Invalid Jira card link.' );
        }

        const issueKey = this.extractJiraIssueKey( link );
        const config = await this.getJiraConfigState();
        const siteUrl = this.normalizeSiteUrl( config.siteUrl || `${parsed.protocol}//${parsed.host}` );
        if ( !siteUrl ) throw new Error( 'Jira site URL is required. Set it in Prompt settings.' );

        const email = this.normalizeJiraEmail( config.email );
        const token = ( await this.context.secrets.get( 'qmJiraApiToken' ) ) || '';
        if ( !email || !token ) {
            throw new Error( 'Jira connection is incomplete. Click Connect Jira and provide valid email/token.' );
        }
        const headers = this.buildJiraHeaders( email, token );

        let issue: any;
        try {
            issue = await this.fetchJiraIssue( siteUrl, issueKey, headers );
        } catch ( error: any ) {
            const rawMessage = error?.message || '';
            const httpStatusMatch = rawMessage.match( /^JIRA_HTTP_(\d+):/ );
            if ( httpStatusMatch ) {
                const statusCode = httpStatusMatch[1];
                throw new Error(
                    `Jira API request failed (${statusCode}). Check issue key (${issueKey}), site URL (${siteUrl}), and access/token permissions for this ticket.`
                );
            }
            throw new Error( `Jira request failed for ${issueKey} at ${siteUrl}. ${rawMessage}` );
        }
        const summary = this.readString( issue?.fields?.summary, '' ).trim();
        const descriptionNode = issue?.fields?.description;
        const description =
            typeof descriptionNode === 'string'
                ? descriptionNode.trim()
                : this.extractJiraDescriptionText( descriptionNode );

        return [
            `Jira Card: ${issueKey}`,
            summary ? `Summary: ${summary}` : 'Summary: (empty)',
            '',
            'Description:',
            description || '(empty)'
        ].join( '\n' );
    }

    private makeNonce(): string {
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        let nonce = '';
        for ( let i = 0; i < 16; i += 1 ) nonce += chars.charAt( Math.floor( Math.random() * chars.length ) );
        return nonce;
    }

    private prepareBuildLaunch( cfg: BuildConfigInput, row: number ): { command?: string; error?: string } {
        const normalizedPath = this.normalizeProjectPath( cfg.projectPath || '' );
        const projectPath = this.sanitizeForCmd( normalizedPath );
        const buildCommand = this.sanitizeForCmd( cfg.buildCommand || '' );
        const delay = Number.isFinite( cfg.timeDelay ) ? Math.max( 0, Math.floor( cfg.timeDelay ) ) : 0;

        if ( !projectPath || !buildCommand ) {
            return { error: `Row ${row}: Project path or build command is empty.` };
        }

        if ( !fs.existsSync( projectPath ) ) {
            return { error: `Row ${row}: Project path not found -> ${projectPath}` };
        }

        const delayPart = delay > 0 ? `timeout /t ${delay} /nobreak >nul && ` : '';
        const command = `cmd.exe /d /c start "Build ${row}" cmd.exe /k "cd /d ""${projectPath}"" && ${delayPart}${buildCommand}"`;

        return { command };
    }

    private getBuildTerminal( workspaceRoot: string ): vscode.Terminal {
        if ( this.buildTerminal && this.buildTerminalRoot !== workspaceRoot ) {
            this.buildTerminal.dispose();
            this.buildTerminal = undefined;
        }
        if ( !this.buildTerminal || this.buildTerminal.exitStatus !== undefined ) {
            this.buildTerminal = vscode.window.createTerminal( {
                name: 'QM Dev Tool Build',
                cwd: vscode.Uri.file( workspaceRoot ),
                shellPath: process.platform === 'win32' ? 'powershell.exe' : undefined
            } );
            this.buildTerminalRoot = workspaceRoot;
        }
        this.buildTerminal.show( true );
        return this.buildTerminal;
    }

    private createParallelBuildTerminal( workspaceRoot: string, row: number ): vscode.Terminal {
        const terminal = vscode.window.createTerminal( {
            name: `QM Dev Tool Build ${row}`,
            cwd: vscode.Uri.file( workspaceRoot ),
            shellPath: process.platform === 'win32' ? 'powershell.exe' : undefined
        } );
        terminal.show( false );
        return terminal;
    }

    private prepareTerminalBuild( cfg: BuildConfigInput, row: number ): { command?: string; error?: string } {
        const projectPath = this.normalizeProjectPath( cfg.projectPath || '' );
        const buildCommand = ( cfg.buildCommand || '' ).trim();
        const delay = Number.isFinite( cfg.timeDelay ) ? Math.max( 0, Math.floor( cfg.timeDelay ) ) : 0;

        if ( !projectPath || !buildCommand ) {
            return { error: `Row ${row}: Project path or build command is empty.` };
        }
        if ( !fs.existsSync( projectPath ) ) {
            return { error: `Row ${row}: Project path not found -> ${projectPath}` };
        }

        const delayPart = delay > 0 ? `; Start-Sleep -Seconds ${delay}` : '';
        return {
            command: `Write-Host "Build ${row}: ${projectPath}"; Push-Location -LiteralPath ${this.quotePowerShellArgument( projectPath )}; try {${delayPart}; ${buildCommand} } finally { Pop-Location }`
        };
    }

    private async runBuildRow( cfg: BuildConfigInput, row: number, mode: string ) {
        const workspaceRoot = this.getWorkspaceRoot();
        const launch = mode === 'terminal' ? this.prepareTerminalBuild( cfg, row ) : this.prepareBuildLaunch( cfg, row );
        if ( launch.error || !launch.command ) {
            return {
                launchedCount: 0,
                total: 1,
                failedRows: [row],
                failedDetails: [launch.error || `Row ${row}: Failed to prepare command.`]
            };
        }

        try {
            if ( mode === 'terminal' ) {
                this.getBuildTerminal( workspaceRoot ).sendText( launch.command, true );
            } else {
                await this.runCommand( launch.command );
            }
            return { launchedCount: 1, total: 1, failedRows: [], failedDetails: [] };
        } catch ( error: any ) {
            return {
                launchedCount: 0,
                total: 1,
                failedRows: [row],
                failedDetails: [`Row ${row}: ${error?.message || 'Failed to launch command.'}`]
            };
        }
    }

    private async runBuilds( configs: BuildConfigInput[], mode: string ) {
        if ( !Array.isArray( configs ) || configs.length === 0 ) {
            throw new Error( 'No build paths configured.' );
        }

        const failedRows: number[] = [];
        const failedDetails: string[] = [];
        const launchTasks: Array<Promise<{ row: number; ok: boolean; error?: string }>> = [];

        for ( let i = 0; i < configs.length; i += 1 ) {
            const row = i + 1;
            const cfg = configs[i];
            const launch = mode === 'terminal' ? this.prepareTerminalBuild( cfg, row ) : this.prepareBuildLaunch( cfg, row );

            if ( launch.error || !launch.command ) {
                failedRows.push( row );
                failedDetails.push( launch.error || `Row ${row}: Failed to prepare command.` );
                continue;
            }

            launchTasks.push(
                ( mode === 'terminal'
                    ? Promise.resolve().then( () => {
                        this.createParallelBuildTerminal( this.getWorkspaceRoot(), row ).sendText( launch.command!, true );
                    } )
                    : this.runCommand( launch.command ) )
                    .then( () => ( { row, ok: true } ) )
                    .catch( ( error: any ) => ( { row, ok: false, error: error?.message || 'Failed to launch command.' } ) )
            );
        }

        const launchResults = await Promise.all( launchTasks );
        for ( const result of launchResults ) {
            if ( !result.ok ) {
                failedRows.push( result.row );
                failedDetails.push( `Row ${result.row}: ${result.error}` );
            }
        }

        const launchedCount = launchResults.filter( ( result ) => result.ok ).length;
        return { launchedCount, total: configs.length, failedRows, failedDetails };
    }

    private parseBranches( input: string ): string[] {
        return input.split( /[\n,]+/ ).map( ( v ) => v.trim() ).filter( Boolean );
    }

    private async getCurrentBranchName( workspaceRoot: string ): Promise<string> {
        const branch = ( await this.runGitCommand( ['rev-parse', '--abbrev-ref', 'HEAD'], workspaceRoot ) ).trim();
        return branch || 'HEAD';
    }

    private async getGitRepositoryRoot( workspaceRoot: string ): Promise<string> {
        const repositoryRoot = ( await this.runGitCommand( ['rev-parse', '--show-toplevel'], workspaceRoot ) ).trim();
        if ( !repositoryRoot ) throw new Error( 'Could not determine the Git repository root.' );
        return path.resolve( repositoryRoot );
    }

    private async resolveBranchTarget( inputBranch: string, workspaceRoot: string ): Promise<{ displayBranch: string; diffBranch: string }> {
        if ( /^HEAD$/i.test( inputBranch ) ) {
            const currentBranch = await this.getCurrentBranchName( workspaceRoot );
            return { displayBranch: currentBranch, diffBranch: currentBranch };
        }
        return { displayBranch: inputBranch, diffBranch: inputBranch };
    }

    private buildBranchDiffReport( results: BranchDiffResult[] ): string {
        return results
            .map( ( result ) => {
                if ( result.error ) return `Branch: ${result.branch}\nError: ${result.error}`;
                return [
                    `Branch: ${result.branch}`,
                    'Changed Files (--name-status):',
                    result.nameStatus.trim() || 'No changed files.',
                    '',
                    'Diff:',
                    result.diff.trim() || 'No diff content.'
                ].join( '\n' );
            } )
            .join( '\n\n==========================================\n\n' );
    }

    private async getBranchDiffs( branchesInput: string ): Promise<string> {
        const branches = this.parseBranches( branchesInput || 'HEAD' );
        if ( branches.length === 0 ) throw new Error( 'Provide at least one branch.' );

        const workspaceRoot = this.getWorkspaceRoot();
        const results: BranchDiffResult[] = [];
        for ( const branch of branches ) {
            try {
                const resolved = await this.resolveBranchTarget( branch, workspaceRoot );
                const nameStatus = await this.runCommand( `git diff master...${resolved.diffBranch} --name-status`, workspaceRoot );
                const diff = await this.runCommand( `git diff master...${resolved.diffBranch}`, workspaceRoot );
                results.push( { branch: resolved.displayBranch, nameStatus, diff } );
            } catch ( error: any ) {
                results.push( { branch, nameStatus: '', diff: '', error: error.message || 'diff failed' } );
            }
        }

        return this.buildBranchDiffReport( results );
    }

    private async getReviewContext(): Promise<string> {
        const workspaceRoot = this.getWorkspaceRoot();
        const repositoryRoot = await this.getGitRepositoryRoot( workspaceRoot );
        const currentBranch = await this.getCurrentBranchName( repositoryRoot );
        const baseBranch = this.getGitBranchSettings().master;
        const comparison = `${baseBranch}...${currentBranch}`;
        const nameStatus = await this.runGitCommand( ['diff', comparison, '--name-status'], repositoryRoot );
        const changedFilesOutput = await this.runGitCommand( ['diff', comparison, '--name-only', '--diff-filter=ACMRTUXB', '-z'], repositoryRoot );
        const diff = await this.runGitCommand( ['diff', comparison], repositoryRoot );
        const changedFiles = changedFilesOutput.split( '\0' ).map( ( file ) => file.trim() ).filter( Boolean );
        const fileContents: string[] = [];
        const unavailableFiles: string[] = [];

        for ( const file of changedFiles ) {
            if ( path.isAbsolute( file ) || file.split( /[\\/]+/ ).includes( '..' ) ) {
                unavailableFiles.push( `${file}: rejected unsafe path` );
                continue;
            }

            try {
                const filePath = path.resolve( repositoryRoot, file );
                if ( !filePath.startsWith( `${repositoryRoot}${path.sep}` ) ) {
                    unavailableFiles.push( `${file}: resolved outside repository root` );
                    continue;
                }
                const buffer = await fs.promises.readFile( filePath );
                if ( buffer.includes( 0 ) ) {
                    unavailableFiles.push( `${file}: binary file` );
                    continue;
                }
                fileContents.push( `File: ${file}\nStatus: READ_OK (complete current file)\n<FULL_FILE_CONTENT>\n${buffer.toString( 'utf8' )}\n</FULL_FILE_CONTENT>` );
            } catch ( error: any ) {
                unavailableFiles.push( `${file}: ${error?.code || error?.message || 'read failed'} (repository root: ${repositoryRoot})` );
            }
        }

        return [
            `Target: ${comparison}`,
            '',
            'Changed Files (--name-status):',
            nameStatus.trim() || 'No changed files.',
            '',
            'Complete Current Contents Of Changed Files:',
            fileContents.join( '\n\n' ) || 'No readable changed files were returned by Git.',
            '',
            'Unavailable Changed Files:',
            unavailableFiles.join( '\n' ) || 'None.',
            '',
            'Diff:',
            diff.trim() || 'No diff content.'
        ].join( '\n' );
    }

    private async runCopilotPrompt( systemInstruction: string, prompt: string ): Promise<PromptRunResult> {
        const [model] = await vscode.lm.selectChatModels( { vendor: 'copilot' } );
        if ( !model ) {
            throw new Error( 'No VS Code chat model available. Sign in to Copilot Chat and retry.' );
        }

        const modelLabel = [
            ( model as any )?.vendor,
            ( model as any )?.family,
            ( model as any )?.id
        ].filter( Boolean ).join( '/' ) || 'copilot/unknown';

        const fullPrompt = [
            systemInstruction ? `System instructions:\n${systemInstruction}` : '',
            prompt
        ].filter( Boolean ).join( '\n\n' );

        const response = await model.sendRequest( [
            vscode.LanguageModelChatMessage.User( fullPrompt )
        ] );

        let output = '';
        for await ( const part of response.text ) output += part;
        return { text: output || 'No model response.', modelLabel };
    }

    private async generateJira( cardContext: string, branchesInput: string, cardLink: string ): Promise<{ text: string; meta: { model: string; jiraFetched: boolean } }> {
        const prompts = this.getPromptSettings();
        const fetchedCardContext = await this.fetchJiraCardContext( cardLink );
        const mergedCardContext = [fetchedCardContext, ( cardContext || '' ).trim()].filter( Boolean ).join( '\n\n---\n\n' );
        const diffReport = await this.getBranchDiffs( branchesInput || 'HEAD' );
        const userPrompt = prompts.jiraPromptTemplate
            .replace( '<INSERT_JIRA_CARD_CONTEXT>', mergedCardContext || '(No Jira context provided)' )
            .replace( '<INSERT_BRANCHES>', branchesInput || 'HEAD' )
            .replace( '<INSERT_GIT_DIFF_OUTPUT>', diffReport || '(No diff output)' );

        const result = await this.runCopilotPrompt( prompts.jiraSystemInstruction, userPrompt );
        return {
            text: `${result.text.trim()}\n\n${QUICK_CHECKLIST_BLOCK}`,
            meta: {
                model: result.modelLabel,
                jiraFetched: Boolean( fetchedCardContext.trim() )
            }
        };
    }

    private async reviewChanges( requestedMode: string, cardLink: string ): Promise<{ text: string; meta: { model: string; target: string; mode: string; jiraFetched: boolean } }> {
        const workspaceRoot = this.getWorkspaceRoot();
        const currentBranch = await this.getCurrentBranchName( workspaceRoot );
        const prompts = this.getPromptSettings();
        const mode = requestedMode === 'jira' ? 'jira' : 'logic';
        const jiraContext = mode === 'jira' ? await this.fetchJiraCardContext( cardLink ) : '';
        if ( mode === 'jira' && !jiraContext ) {
            throw new Error( 'Enter a Jira ticket link for Jira-guided review.' );
        }
        const diffReport = await this.getReviewContext();
        const promptWithContext = prompts.reviewPromptTemplate.includes( '<INSERT_GIT_DIFF_OUTPUT>' )
            ? prompts.reviewPromptTemplate.replace( '<INSERT_GIT_DIFF_OUTPUT>', diffReport || '(No diff output)' )
            : `${prompts.reviewPromptTemplate}\n\nReview context:\n${diffReport || '(No diff output)'}`;
        const modeInstructions = mode === 'jira'
            ? `REVIEW MODE: JIRA-GUIDED CODE REVIEW
Use the ticket to understand intent and scope, then verify the implementation against the full-file contents and diff. Code evidence determines what the implementation does; Jira determines what it is expected to do.

JIRA TICKET CONTEXT:
${jiraContext}

Start with a short Ticket Check section. For each explicit acceptance criterion or clear requirement, use one line: PASS, PARTIAL, FAIL, or CANNOT VERIFY, followed by a brief reason. Do not invent requirements. Include Questions only when an unclear requirement blocks the review. Report a failed requirement as an issue only when the supplied code proves the gap. Jira text explains intent but does not prove the code is correct.`
            : `REVIEW MODE: LOGIC REVIEW
Check the changed logic for incorrect conditions, null and boundary cases, state changes, async order, fallbacks, duplicate execution, regressions, and framework-version differences. Report verified defects only. Keep optional simplifications out of the issue list and do not invent product requirements.`;
        const userPrompt = [
            modeInstructions,
            promptWithContext,
            REVIEW_GROUNDING_RULES
        ].join( '\n\n' );
        const result = await this.runCopilotPrompt( prompts.reviewSystemInstruction, userPrompt );
        return {
            text: result.text,
            meta: {
                model: result.modelLabel,
                target: `${this.getGitBranchSettings().master}...${currentBranch}`,
                mode,
                jiraFetched: Boolean( jiraContext )
            }
        };
    }
}
