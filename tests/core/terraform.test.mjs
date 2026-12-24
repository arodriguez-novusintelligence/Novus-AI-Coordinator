import test from "node:test";
import assert from "node:assert/strict";
import { designInfrastructure, summarizePlan, planInfrastructure } from "../../core/terraform.mjs";

const actor = {id:"test", grants:{demo:["plan_infrastructure"]}};
const input = {project:"demo", environment:"dev", plan_version:1};
const policy = {...input, account:"000000000000", region:"us-east-1", plan_hash:"a".repeat(64),
  features:["data"], budget_usd_micros:0, max_resources:1, planners:["test"]};
const design = (patch = {}) => designInfrastructure(actor, input, {...policy, ...patch});

test("Terraform rechaza PROD, permisos ajenos, versiones distintas y módulos arbitrarios", async () => {
  for (const patch of [{environment:"prod"},{project:"other"},{plan_version:2},{cursor:"",apply:true}])
    await assert.rejects(designInfrastructure(actor,{...input,...patch},policy));
  await assert.rejects(designInfrastructure({...actor,grants:{}},input,policy));
  for (const patch of [{planners:[]},{features:["../web"]},{features:["api"]},{features:[]},{budget_usd_micros:-1}])
    await assert.rejects(design(patch));
  const d = await design();
  assert.deepEqual(Object.keys(d.sources).sort(), [".terraform.lock.hcl","data.tf","main.tf","terraform.tfvars.json"]);
  assert.deepEqual((await design({features:["api"],artifact_sha256:"b".repeat(64)})).services, ["api","identity"]);
});

test("Terraform clasifica cambios y bloquea sustituciones, costes desconocidos y excesos", async () => {
  const d = await design();
  const plan = {format_version:"1.2",terraform_version:"1.13.5",complete:true,resource_changes:
    [["update"],["delete","create"],["delete"],["create"]].map((actions,i) => ({
      mode:"managed",address:"aws_test.resource"+i,change:{actions},
    }))};
  const page = summarizePlan(d,plan,{limit:2});
  assert.equal(page.output.destructive,true);
  assert.deepEqual(page.audit.changes.map(c=>c.action),["update","replace","delete","create"]);
  assert.equal(page.audit.execution_authorized,false);
  assert.deepEqual(page.audit.blockers,["OFFLINE_ONLY","APPROVAL_REQUIRED","DESTRUCTIVE","RESOURCE_LIMIT","COST_UNKNOWN"]);
  assert.equal(page.output.estimate.amount,null);
  const next = summarizePlan(d,plan,{cursor:page.output.changes.next_cursor});
  assert.equal(next.output.changes.items.length,2);
  assert.equal(next.output.plan_hash,page.output.plan_hash);
  assert.equal(next.output.changes.next_cursor,null);
  const priced = await design({monthly_usd_micros:{data:1500000}});
  const report = summarizePlan(priced,plan,{});
  assert.equal(report.output.estimate.amount,1.5);
  assert.ok(report.audit.blockers.includes("BUDGET_EXCEEDED"));
  assert.throws(()=>summarizePlan(priced,plan,{cursor:page.output.changes.next_cursor}));
  assert.throws(()=>summarizePlan(d,{...plan,complete:false},{}));
  plan.resource_changes[0].change.actions=["forget"];
  assert.throws(()=>summarizePlan(d,plan,{}));
});

const { NAC_TF_BINARY:binary, NAC_TF_MIRROR:mirror } = process.env;
test("Terraform real con proveedor local, sin credenciales AWS", {
  skip: binary && mirror ? false : "Requiere Terraform y espejo de proveedores",
}, async () => {
  for (const [features,count] of [[["data"],1],[["api","data","web"],18]]) {
    const {output,audit} = await planInfrastructure({
      actor,input,binary,mirror,policy:{...policy,features,artifact_sha256:"b".repeat(64)},
    });
    assert.equal(output.changes.items.length,count);
    assert.ok(output.changes.items.every(c=>c.action==="create"));
    assert.equal(audit.execution_authorized,false);
    const {TOOLS_V2} = await import("../../contract/mcp-v2.mjs");
    TOOLS_V2.plan_infrastructure.output.parse(output);
  }
});
