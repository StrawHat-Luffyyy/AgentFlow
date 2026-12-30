# AgentFlow CLI

Creates, publishes and runs AgentFlow workflows from the terminal, and operates their runs. Needs Node 24.

```bash
agentflow init my-project   # a workflow with your own steps, and a worker
agentflow login             # the credential goes to the operating system's credential store
agentflow dev               # publish the workflows and run their steps here, again after every change
agentflow deploy            # publish the workflows that changed
agentflow logs --follow     # what happens in the newest run
```

`agentflow <command> --help` explains the rest. In CI, set `AGENTFLOW_URL` and `AGENTFLOW_TOKEN` instead of logging in.
