import {test} from 'node:test';
import assert from 'node:assert/strict';
import {projectsToWarm} from '../src/projects.ts';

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
