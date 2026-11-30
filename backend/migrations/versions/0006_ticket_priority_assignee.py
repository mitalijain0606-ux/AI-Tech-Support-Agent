"""tickets.priority, tickets.assigned_to

Revision ID: 0006
Revises: 0005
Create Date: 2026-11-30

Triage fields for the support console. priority has a server default ("medium"), so
existing tickets get it; assigned_to is nullable (nobody assigned yet).
"""
from alembic import op
import sqlalchemy as sa


revision = '0006'
down_revision = '0005'
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table('tickets', schema=None) as batch_op:
        batch_op.add_column(sa.Column('priority', sa.String(), nullable=False, server_default='medium'))
        batch_op.add_column(sa.Column('assigned_to', sa.String(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table('tickets', schema=None) as batch_op:
        batch_op.drop_column('assigned_to')
        batch_op.drop_column('priority')
