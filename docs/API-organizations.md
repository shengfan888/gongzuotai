# 客户组织与成员 API

命令沿用 `POST /api/v1/commands` 和 `Idempotency-Key`。成员管理按 `org_memberships` 中当前有效的岗位判断；`actor.org_id` 只是所选工作空间，不能单独证明权限。客户组织成员资格不会生成任何项目成员记录。

## 读模型

`readOrganizations(db, actor)` 返回：

- `customer_organizations`: 当前账号所属且未到期的客户组织 `{id,name,brand_asset_id,revision,is_demo,my_role,membership_revision,membership_expires_at}`。
- `organization_members`: 仅该组织 owner/manager 可见 `{org_id,user_id,name,role,status,expires_at,revision,joined_at}`；不返回手机号、权限数组或其它组织资料。
- `organization_invitations`: 仅该组织 owner/manager 可见发出的邀请 `{id,org_id,target_user_id,role,status,expires_at,member_expires_at,revision,created_at}`；邀请尚未接受不返回目标账号姓名。
- `my_organization_invitations`: 当前账号收到且仍有效的待接受邀请 `{id,org_id,organization_name,role,expires_at,member_expires_at,revision}`。

没有有效资格的组织不会出现在任何管理数组。非管理成员只看到自己的组织概况。品牌标识是私有文件 ID，不是公开 URL；原件不可作为公开图片链接。

## 命令

- `organization.create`: `{name}`。已验证客户账号创建企业客户组织并成为不设期限的 owner；不会替换个人空间或自动切换身份。
- `organization.update`: `{org_id,expected_revision,name,brand_asset_id?:uuid|null}`。owner/manager；品牌文件必须属于此组织、purpose=brand、visibility=private、图片、已通过扫描且确认使用权。
- `organization.invite`: `{org_id,target_user_id,role:'owner'|'manager'|'member',expires_at,member_expires_at?:ISO|null}`。owner 可邀请全部岗位；manager 仅可邀请 member。目标只能是对方主动提供的已注册且已验证用户 UUID，不提供手机号查询或枚举接口。owner 不设成员到期时间。
- `organization.invitation.accept`: `{invitation_id,expected_revision}`。仅目标账号明确接受，且账号仍已验证、邀请未过期、邀请人仍有授权；随后新增或恢复组织成员资格。
- `organization.invitation.reject`: `{invitation_id,expected_revision}`。仅目标账号拒绝。
- `organization.invitation.revoke`: `{invitation_id,expected_revision,reason}`。当前 owner/manager 撤回仍未接受的邀请，manager 仅能处理 member 岗位邀请。
- `organization.member.update`: `{org_id,user_id,expected_revision,role:'owner'|'manager'|'member',expires_at?:ISO|null}`。owner 管理岗位；manager 仅能调整 member 的有效期。owner 不能设到期日。
- `organization.member.revoke`: `{org_id,user_id,expected_revision,reason}`。owner 或可管理该成员的 manager；不删除历史。不得剥夺最后一个有效、无到期日的 owner。下一次读取/命令立即使用新资格。

日期均为完整 ISO 时间。组织资料和成员资料分别用各自 revision。邀请创建只形成站内待办，不代替对方接受、不发送外部消息；成功接受后由账号上下文接口切换到该组织。项目仍须逐项授权。
