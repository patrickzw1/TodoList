"""Validate the input contracts returned by the STDIO tools/list smoke test."""
import json
import sys
from pathlib import Path

from jsonschema import Draft202012Validator


tools = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
schemas = {tool['name']: tool['inputSchema'] for tool in tools}
assert len(schemas) == len(tools) == 17
validators = {}
for name, schema in schemas.items():
    Draft202012Validator.check_schema(schema)
    assert schema['type'] == 'object' and schema['additionalProperties'] is False, name
    validators[name] = Draft202012Validator(schema)

get = {'task_id':'t'}
many = {'task_ids':['t']}
file = {'task_id':'t', 'file_id':'f'}
version = {'task_id':'t', 'expected_version':1}
import_file = {**version, 'request_id':'log'}
text = {'name':'说明.md', 'body':'内容'}
search = {'query':'内容'}
projects = [{'project_id':'p', 'name':'新版'}]
cases = [
 ('list_projects', {}, True), ('list_projects', {'limit':100}, True), ('list_projects', {'limit':101}, False), ('list_projects', {'match_mode':'fuzzy'}, False),
 ('list_tasks', {'status':'todo','filter':{'statuses':['todo','done']}}, True),
 ('list_tasks', {'filter':{'priorities':['urgent']}}, False), ('list_tasks', {'filter':{'bogus':True}}, False),
 ('task_stats', {}, True), ('task_stats', {'filter':None}, False),
 ('get_task', {}, False), ('get_task', get, True), ('get_task', {**get,'task_ids':None}, True),
 ('get_task', many, True), ('get_task', {**many,'task_id':''}, True),
 ('get_task', {**many,'task_id':None}, False), ('get_task', {**many,'task_ids':[]}, False),
 ('get_task', {**many,'task_ids':['t','t']}, False),
 ('get_task', {**get,**many}, False),
 ('get_task', {**get,'sections':['attachments','images','acceptanceCriteria']}, True),
 ('get_task', {**get,'fields':['title'],'description_limit':0}, True),
 ('get_task', {**get,'sections':[],'fields':None,'projection':'full','description_limit':16001}, True),
 ('get_task', {**get,'projection':'ids','description_limit':0}, True),
 ('get_task', {**many,'projection':None,'description_limit':0}, True),
 ('get_task', {**many,'projection':'full','description_limit':0}, False),
 ('get_task', {**get,'projection':'compact','fields':['description'],'description_limit':0}, False),
 ('get_task', {**get,'description_limit':0}, False),
 ('get_task', {**get,'description_limit':16000}, True),
 ('get_task', {**get,'description_limit':16001}, False),
 ('get_task', {**get,'description_limit':None,'fields':['description']}, True),
 ('get_task_activity', {**get,'limit':50}, True), ('get_task_activity', {**get,'limit':51}, False),
 ('reorder_tasks', {'project_id':'p','archived':False,'expected_workspace_version':1,'task_ids':['t']}, True),
 ('reorder_tasks', {'project_id':'p','archived':False,'expected_workspace_version':1,'task_ids':['t','t']}, False),
 ('create_project', {'name':'新项目','request_id':None}, True),
 ('create_task', {'project_id':'p','title':'任务','acceptance_criteria':['旧格式',{'title':'新版','completed':True}]}, True),
 ('create_task', {'project_id':'p','title':'任务','subtasks':[{'title':'子任务','legacy':True}]}, False),
 ('update_task', {**version,'title':'新版'}, True),
 ('update_task', {**version,'description':'', 'description_edit':None}, True),
 ('update_task', {**version,'description':'','description_edit':{'action':'append'},'request_id':'k'}, False),
 ('update_task', {**version,'description_edit':{'action':'append'}}, False),
 ('update_task', {**version,'description_edit':{'action':'append','old':None},'request_id':'k'}, True),
 ('update_task', {**version,'description_edit':{'action':'replace','old':None},'request_id':'k'}, False),
 ('update_task', {**version,'subtask_edits':[{'action':'set_completed','item_id':'i'}],'request_id':'k'}, False),
 ('update_task', {**version,'subtask_edits':[{'action':'set_completed','item_id':'i','completed':False}],'request_id':'k'}, True),
 ('batch_update', {'request_id':'k'}, False), ('batch_update', {'request_id':'k','projects':projects}, False),
 ('batch_update', {'request_id':'k','projects':projects,'expected_workspace_version':None}, False),
 ('batch_update', {'request_id':'k','projects':projects,'expected_workspace_version':1}, True),
 ('batch_update', {'request_id':'k','tasks':[{**version,'description_edit':{'action':'append'}}]}, True),
 ('add_task_attachment', {**import_file,'text':text,'source_path':''}, True),
 ('add_task_attachment', {**import_file,'text':None,'source_path':'z:/notes.md'}, True),
 ('add_task_attachment', {**import_file,'text':text,'source_path':'z:/notes.md'}, False),
 ('add_task_attachment', {**import_file,'text':None,'source_path':''}, False),
 ('add_task_image', {**import_file,'text':None,'source_path':'z:/im.png'}, True),
 ('add_task_image', {**import_file,'text':text,'source_path':'z:/im.png'}, False),
 ('add_task_image', {**import_file,'text':None}, False),
 ('list_task_files', {**get,'kind':'images','limit':50}, True), ('list_task_files', {**get,'kind':'documents'}, False),
 ('remove_task_files', {**import_file,'file_ids':['f']}, True), ('remove_task_files', {**import_file,'file_ids':['f','f']}, False),
 ('read_task_file', {**file,'max_bytes':65536}, True), ('read_task_file', {**file,'max_bytes':65537}, False),
 ('read_task_file', {**file,'max_bytes':262144,'original':True}, True), ('read_task_file', {**file,'max_bytes':262145,'original':True}, False),
 ('search_file_content', {**search,'task_ids':['t'],'project_id':None}, True),
 ('search_file_content', {**search,'project_id':'p','task_ids':None}, True),
 ('search_file_content', {**search,'project_id':'p','task_ids':['t']}, False),
 ('search_file_content', search, False),
 ('workspace_info', {'since':None}, True), ('workspace_info', {'limit':201}, False),
]
for name, payload, allowed in cases:
    errors = list(validators[name].iter_errors(payload))
    assert (not errors) == allowed, (name, payload, allowed, [error.message for error in errors])
assert set(name for name, *_ in cases) == schemas.keys()
for name, validator in validators.items():
    baseline = next(payload for tool, payload, ok in cases if tool == name and ok)
    assert not validator.is_valid({**baseline, 'legacy_hint':True}), name

print(f'{len(schemas)} schemas and {len(cases) + len(schemas)} Draft 2020-12 cases passed.')
