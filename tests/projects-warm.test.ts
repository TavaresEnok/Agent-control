import {test} from 'node:test';
import assert from 'node:assert/strict';
import {projectsToWarm,warmProjects,ProjectUnavailable} from '../src/projects.ts';
import {Refusal} from '../src/contracts.ts';

const p=(id:string)=>({id,repo:`/repos/${id}`});

test('projectsToWarm skips the default project and projects without a manager context',()=>{
 const projects=[p('default'),p('a'),p('b')];
 assert.deepEqual(projectsToWarm('default',projects,[{projectId:'default'},{projectId:'a'}],4),[p('a')]);
});
test('projectsToWarm ignores contexts of unknown projects and an absent transport',()=>{
 assert.deepEqual(projectsToWarm('default',[p('a')],[{projectId:'other'}],4),[]);
 assert.deepEqual(projectsToWarm('default',[p('a')],undefined,4),[]);
});
test('projectsToWarm leaves room for the default runtime within the limit',()=>{
 const projects=[p('a'),p('b'),p('c'),p('d')],contexts=projects.map(x=>({projectId:x.id}));
 assert.deepEqual(projectsToWarm('default',projects,contexts,4),[p('a'),p('b'),p('c')]);
 assert.deepEqual(projectsToWarm('default',projects,contexts,1),[]);
});
test('warmProjects isolates a failure and reports only the id and code',async()=>{
 const opened:string[]=[],lines:string[]=[];
 await warmProjects([p('a'),p('b'),p('c')],async id=>p(id),async project=>{if(project.id==='a')throw new ProjectUnavailable('PROJECT_RUNTIME_LIMIT');if(project.id==='b')throw Error('secret /path/token');opened.push(project.id);},new AbortController().signal,line=>lines.push(line));
 assert.deepEqual(opened,['c']);
 assert.deepEqual(lines,['PROJECT_RUNTIME_WARM_FAILED a PROJECT_RUNTIME_LIMIT','PROJECT_RUNTIME_WARM_FAILED b']);
});
test('warmProjects skips an unauthorized project and reports a refusal code',async()=>{
 const opened:string[]=[],lines:string[]=[];
 await warmProjects([p('a'),p('b'),p('c')],async id=>{if(id==='a')return null;if(id==='b')throw new Refusal('PROJECT_REPOSITORY_IDENTITY_CHANGED',409);return p(id);},async project=>{opened.push(project.id);},new AbortController().signal,line=>lines.push(line));
 assert.deepEqual(opened,['c']);
 assert.deepEqual(lines,['PROJECT_RUNTIME_WARM_FAILED a PROJECT_FORBIDDEN','PROJECT_RUNTIME_WARM_FAILED b PROJECT_REPOSITORY_IDENTITY_CHANGED']);
});
test('warmProjects opens nothing once shutdown begins',async()=>{
 const opened:string[]=[],lines:string[]=[];const abort=new AbortController();
 await warmProjects([p('a'),p('b')],async id=>{if(id==='a')abort.abort();return p(id);},async project=>{opened.push(project.id);},abort.signal,line=>lines.push(line));
 assert.equal(opened.length,0);assert.equal(lines.length,0);
 await warmProjects([p('a')],async id=>p(id),async project=>{opened.push(project.id);},abort.signal,line=>lines.push(line));
 assert.deepEqual(opened,[]);
});
